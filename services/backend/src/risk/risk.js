// Risk scores (SW-T33), contract: POST and GET /api/v1/risk/scores (SW-T4, PR #45).
// POST: the CE risk job (service token, scope risk:write) sends 1-200 RiskScore records.
//       Upsert on (logId, modelVersion); unknown log ids are rejected one by one, the rest is stored.
//       A score older (scoredAt) than the one already stored for that pair is rejected as STALE_SCORE.
// GET:  dashboard admin, highest score first, the latest score of each event.
// Advisory only: nothing here affects credential issuance.
import { randomUUID } from "node:crypto";
import { ApiError, validationFailed } from "../auth/errors.js";
import { sendError, sendJson } from "../auth/http.js";
import { requireAuth, requireDashboardAdmin, requireService } from "../auth/middleware.js";
import { iso, params } from "../lib/db.js";
import { isTimestamp, isUuid, readQuery } from "../lib/query.js";

const PATH = "/api/v1/risk/scores";
export const MAX_BATCH = 200;
export const MAX_BODY_BYTES = 256 * 1024; // 200 records; other routes keep 16 KiB
export const WRITE_LIMIT = { max: 60, windowMs: 60_000 }; // per service client
const LABELS = ["normal", "suspicious", "anomalous"];
const FIELDS = ["logId", "score", "label", "topFactors", "scoredAt", "modelVersion"];
// Door events are `evt-<access_events.event_id>` (review of PR #36: bleId + seq repeats after a device replacement).
const DOOR_LOG_ID = /^evt-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
// Credential decisions (access_decisions.decision_seq, migration 0010) can be scored too (migration 0012).
const DECISION_LOG_ID = /^dec-([0-9]{1,18})$/;
const FUTURE_SKEW_MS = 5 * 60 * 1000;

export function createClientRateLimiter({ max, windowMs }, now = () => Date.now()) {
  const hits = new Map();
  return function check(key) {
    const at = now();
    const recent = (hits.get(key) ?? []).filter((t) => at - t < windowMs);
    if (recent.length >= max) {
      hits.set(key, recent);
      const retryAfter = Math.max(Math.ceil((recent[0] + windowMs - at) / 1000), 1);
      throw new ApiError(429, "RATE_LIMITED", "Too many risk score requests", {
        headers: { "retry-after": String(retryAfter) },
      });
    }
    recent.push(at);
    hits.set(key, recent);
  };
}

async function readJsonArray(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ApiError(413, "VALIDATION_FAILED", "Request body is too large");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (Array.isArray(value)) return value;
  } catch {
    // fall through
  }
  throw validationFailed([{ field: "body", issue: "must be a JSON array of RiskScore" }]);
}

// Checks every record and throws one 400 listing every problem (field names like "[3].score").
export function validateScores(body, now = new Date()) {
  const details = [];
  if (body.length < 1 || body.length > MAX_BATCH) {
    throw validationFailed([{ field: "body", issue: `must contain 1 to ${MAX_BATCH} scores` }]);
  }
  const seen = new Set();
  const scores = body.map((item, i) => {
    const at = (field, issue) => details.push({ field: `[${i}]${field ? `.${field}` : ""}`, issue });
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      at("", "must be an object");
      return null;
    }
    for (const key of Object.keys(item)) if (!FIELDS.includes(key)) at(key, "unknown field");
    const { logId, score, label, topFactors, scoredAt, modelVersion } = item;
    if (typeof logId !== "string" || logId.length < 1 || logId.length > 64) at("logId", "must be a log id");
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) at("score", "must be 0 to 1");
    if (!LABELS.includes(label)) at("label", `must be one of ${LABELS.join(", ")}`);
    if (!Array.isArray(topFactors) || topFactors.length > 3 ||
        topFactors.some((f) => typeof f !== "string" || f.length < 1 || f.length > 100)) {
      at("topFactors", "must be 0 to 3 strings of 1 to 100 characters");
    }
    if (!isTimestamp(scoredAt)) at("scoredAt", "must be an RFC 3339 date-time");
    else if (Date.parse(scoredAt) > now.getTime() + FUTURE_SKEW_MS) at("scoredAt", "must not be in the future");
    if (typeof modelVersion !== "string" || modelVersion.length < 1 || modelVersion.length > 100) {
      at("modelVersion", "must be 1 to 100 characters");
    }
    const key = `${logId}\u0000${modelVersion}`;
    if (seen.has(key)) at("", "same logId and modelVersion appear twice in this batch");
    seen.add(key);
    return item;
  });
  if (details.length) throw validationFailed(details);
  return scores;
}

// Score cursor for GET: { s: score text, i: risk_score_id }.
const encodeScoreCursor = (score, id) => Buffer.from(JSON.stringify({ s: String(score), i: id })).toString("base64url");
function decodeScoreCursor(text) {
  try {
    const { s, i } = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    // Checked fully before the query: a bad score or id would otherwise fail in the ::numeric/::uuid cast (review of #50).
    if (typeof s !== "string" || !/^(0(\.[0-9]{1,3})?|1(\.0{1,3})?)$/.test(s) || !isUuid(i)) return null;
    return { score: s, id: i };
  } catch {
    return null;
  }
}

const toApiScore = (row) => ({
  logId: row.log_id,
  score: Number(row.score),
  label: row.label,
  topFactors: row.top_factors,
  scoredAt: iso(row.scored_at),
  modelVersion: row.model_version,
});

export function createRiskHandlers({ pool, now = () => new Date() }) {
  return {
    // Returns { stored, rejected }.
    async store(scores, clientId) {
      // Map API log ids to their rows: evt-<event_id> (door event) or dec-<n> (credential decision, review of #61).
      const events = [...new Set(scores.map((s) => s.logId).filter((id) => DOOR_LOG_ID.test(id)))];
      const decisions = [...new Set(scores.map((s) => s.logId).filter((id) => DECISION_LOG_ID.test(id)))];
      const targetOf = new Map(); // logId -> { event_id } | { decision_id }
      if (events.length) {
        const { rows } = await pool.query(
          `SELECT x.log_id, e.event_id
           FROM unnest($1::text[], $2::uuid[]) AS x(log_id, event_id)
           JOIN access_events e ON e.event_id = x.event_id`,
          [events, events.map((id) => DOOR_LOG_ID.exec(id)[1])],
        );
        for (const row of rows) targetOf.set(row.log_id, { event_id: row.event_id });
      }
      if (decisions.length) {
        const { rows } = await pool.query(
          `SELECT x.log_id, a.decision_id
           FROM unnest($1::text[], $2::bigint[]) AS x(log_id, seq)
           JOIN access_decisions a ON a.decision_seq = x.seq`,
          [decisions, decisions.map((id) => DECISION_LOG_ID.exec(id)[1])],
        );
        for (const row of rows) targetOf.set(row.log_id, { decision_id: row.decision_id });
      }
      const rejected = [];
      const known = [];
      const written = [];
      for (const s of scores) {
        if (targetOf.has(s.logId)) known.push(s);
        else rejected.push({ logId: s.logId, reason: "UNKNOWN_LOG" });
      }
      // One statement per upsert key: (event_id, model_version) or (decision_id, model_version).
      for (const [column, constraint] of [["event_id", "risk_scores_event_model_key"], ["decision_id", "risk_scores_decision_model_key"]]) {
        const rows = known.filter((s) => targetOf.get(s.logId)[column]);
        if (!rows.length) continue;
        const { rows: saved } = await pool.query(
          `INSERT INTO risk_scores (risk_score_id, ${column}, log_id, model_version, score, label, top_factors,
             scored_at, scored_by_client)
           SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::numeric[], $6::text[],
             $7::jsonb[], $8::timestamptz[], $9::text[])
           ON CONFLICT ON CONSTRAINT ${constraint} DO UPDATE SET
             log_id = EXCLUDED.log_id, score = EXCLUDED.score, label = EXCLUDED.label,
             top_factors = EXCLUDED.top_factors, scored_at = EXCLUDED.scored_at,
             scored_by_client = EXCLUDED.scored_by_client, received_at = now()
           -- A late retry of an older score never replaces a newer one (same scoredAt = same score, replaced).
           WHERE risk_scores.scored_at <= EXCLUDED.scored_at
           RETURNING log_id, model_version`,
          [
            rows.map(() => randomUUID()),
            rows.map((s) => targetOf.get(s.logId)[column]),
            rows.map((s) => s.logId),
            rows.map((s) => s.modelVersion),
            rows.map((s) => s.score),
            rows.map((s) => s.label),
            rows.map((s) => JSON.stringify(s.topFactors)),
            rows.map((s) => s.scoredAt),
            rows.map(() => clientId),
          ],
        );
        written.push(...saved);
      }
      const done = new Set(written.map((row) => `${row.log_id}\u0000${row.model_version}`));
      let stored = 0;
      for (const s of known) {
        if (done.has(`${s.logId}\u0000${s.modelVersion}`)) stored += 1;
        else rejected.push({ logId: s.logId, reason: "STALE_SCORE" });
      }
      return { stored, rejected };
    },

    async list(searchParams) {
      // This list is sorted by score, so it has its own cursor; readQuery only knows time cursors.
      const rest = new URLSearchParams(searchParams);
      rest.delete("cursor");
      const q = readQuery(rest, {
        from: "timestamp",
        to: "timestamp",
        minScore: "number01",
        userId: "uuid",
        doorId: "uuid",
      });
      const cursorText = searchParams.get("cursor");
      const cursor = cursorText === null ? null : decodeScoreCursor(cursorText);
      if (cursorText !== null && !cursor) throw validationFailed([{ field: "cursor", issue: "is not valid" }]);
      const p = params();
      const where = [`r.score >= ${p.add(q.minScore ?? 0.7)}`];
      if (cursor) where.push(`(r.score, r.risk_score_id) < (${p.add(cursor.score)}::numeric, ${p.add(cursor.id)}::uuid)`);
      if (q.from) where.push(`coalesce(e.occurred_at_device, a.evaluated_at) >= ${p.add(q.from)}`);
      if (q.to) where.push(`coalesce(e.occurred_at_device, a.evaluated_at) < ${p.add(q.to)}`);
      if (q.userId) where.push(`coalesce(e.user_id, a.user_id) = ${p.add(q.userId)}`);
      if (q.doorId) where.push(`coalesce(e.door_id, a.door_id) = ${p.add(q.doorId)}`);
      // The latest score of each door event or decision.
      const { rows } = await pool.query(
        `SELECT r.* FROM (
           SELECT DISTINCT ON (coalesce(event_id, decision_id)) * FROM risk_scores
           ORDER BY coalesce(event_id, decision_id), scored_at DESC, received_at DESC
         ) r
         LEFT JOIN access_events e ON e.event_id = r.event_id
         LEFT JOIN access_decisions a ON a.decision_id = r.decision_id
         WHERE ${where.join(" AND ")}
         ORDER BY r.score DESC, r.risk_score_id DESC
         LIMIT ${p.add(q.limit + 1)}`,
        p.values,
      );
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      return {
        data: page.map(toApiScore),
        page: { limit: q.limit, nextCursor: rows.length > q.limit ? encodeScoreCursor(last.score, last.risk_score_id) : null },
      };
    },
  };
}

export function createRiskRoutes({ pool, authService, serviceTokens, now = () => new Date(),
  limit = createClientRateLimiter(WRITE_LIMIT) }) {
  const handlers = createRiskHandlers({ pool, now });
  return async function handleRiskRoute(request, response) {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname.replace(/\/$/, "") !== PATH || !["GET", "POST"].includes(request.method)) return false;
    try {
      if (request.method === "POST") {
        const { client } = await requireService(request, serviceTokens, "risk:write");
        limit(client.id);
        const scores = validateScores(await readJsonArray(request), now());
        sendJson(response, 200, await handlers.store(scores, client.id));
      } else {
        const auth = await requireAuth(request, authService);
        requireDashboardAdmin(auth);
        sendJson(response, 200, await handlers.list(url.searchParams));
      }
    } catch (error) {
      sendError(response, error);
    }
    return true;
  };
}
