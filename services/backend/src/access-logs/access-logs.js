// Access logs (SW-T4 /access-logs and /me/access-logs), read-only.
// Two sources in one list, newest first:
//   device:   access_events, door events uploaded by the door (SW-T35), id `evt-<event_id>`;
//   issuance: access_decisions, every POST /access/credentials decision (SW-T13), id `dec-<n>`.
// event_id is CE's uuid5("<device_id>:<seq>"), unique even when a door's device is replaced and its sequence
// starts again (review of PR #36); the door's own counter stays in `seq`.
// riskScore is the latest score of the row from risk_scores (SW-T33; decisions too, migration 0012).
import { ApiError, conflict, notFound, validationFailed } from "../auth/errors.js";
import { sendError, sendJson } from "../auth/http.js";
import { requireAuth } from "../auth/middleware.js";
import { inTransaction, iso, params, writeAudit } from "../lib/db.js";
import { cursorTime, decisionSeqOf, encodeCursor, isUuid, readQuery, rejectUnknown } from "../lib/query.js";

const DOOR_LOG_ID = /^evt-([0-9a-f-]{36})$/;

// One row shape for both sources, alias `l`. `event_id` is the row's UUID (event_id or decision_id),
// so keyset cursors and the live stream work the same for both.
export const LOG_SELECT = `
  SELECT l.*, ${cursorTime("l.occurred_at_device")} AS cursor_time,
         (to_jsonb(d) -> 'ble_id')::bigint AS door_ble_id, d.display_name AS door_name, u.display_name AS user_name
  FROM (
    SELECT 'device'::text AS source, e.event_id, NULL::bigint AS decision_seq, e.door_id, e.device_sequence,
           e.user_id, e.credential_ref, e.decision, e.reason_code, e.occurred_at_device, e.received_at_server,
           e.time_source, e.rssi_dbm, e.offline_review_required, e.reviewed_at, e.reviewed_by_user_id, e.review_result,
           r.score AS risk_score
    FROM access_events e
    LEFT JOIN LATERAL (
      SELECT score FROM risk_scores rs WHERE rs.event_id = e.event_id ORDER BY rs.scored_at DESC, rs.received_at DESC LIMIT 1
    ) r ON true
    UNION ALL
    SELECT 'issuance'::text, a.decision_id, a.decision_seq, a.door_id, NULL::bigint,
           a.user_id, a.credential_id, a.decision, a.reason_code, a.evaluated_at, a.created_at,
           'server_clock'::text, a.client_rssi, false, NULL::timestamptz, NULL::uuid, NULL::text, ra.score
    FROM access_decisions a
    LEFT JOIN LATERAL (
      SELECT score FROM risk_scores rs WHERE rs.decision_id = a.decision_id ORDER BY rs.scored_at DESC, rs.received_at DESC LIMIT 1
    ) ra ON true
  ) l
  LEFT JOIN doors d ON d.door_id = l.door_id
  LEFT JOIN users u ON u.user_id = l.user_id`;

const LOG_CANDIDATES = `
  SELECT 'device'::text AS source, e.event_id, NULL::bigint AS decision_seq, e.door_id, e.device_sequence,
         e.user_id, e.credential_ref AS credential_ref, e.decision, e.reason_code, e.occurred_at_device,
         e.received_at_server, e.time_source, e.rssi_dbm AS rssi_dbm, e.offline_review_required, e.reviewed_at,
         e.reviewed_by_user_id, e.review_result
  FROM access_events e
  UNION ALL
  SELECT 'issuance'::text, a.decision_id, a.decision_seq, a.door_id, NULL::bigint,
         a.user_id, a.credential_id, a.decision, a.reason_code, a.evaluated_at, a.created_at,
         'server_clock'::text, a.client_rssi, false, NULL::timestamptz, NULL::uuid, NULL::text
  FROM access_decisions a`;

// Offline grants need a review (ADR-0003); the admin approves or flags them (POST /access-logs/{logId}/review,
// migration 0014). Issuance rows never need one.
const reviewStatus = (row) =>
  !row.offline_review_required ? "not_required" : !row.reviewed_at ? "pending"
    : row.review_result === "flagged" ? "flagged" : "approved";
const REVIEW_SQL = {
  not_required: "NOT l.offline_review_required",
  pending: "l.offline_review_required AND l.reviewed_at IS NULL",
  approved: "l.offline_review_required AND l.reviewed_at IS NOT NULL AND l.review_result = 'approved'",
  flagged: "l.offline_review_required AND l.reviewed_at IS NOT NULL AND l.review_result = 'flagged'",
};

export function toApiLog(row) {
  if (row.source === "issuance") {
    return {
      id: `dec-${row.decision_seq}`,
      occurredAt: iso(row.occurred_at_device),
      receivedAt: iso(row.received_at_server),
      timeSource: "server_clock",
      userId: row.user_id ?? null,
      userName: row.user_name ?? null,
      doorId: row.door_id ?? null,
      doorName: row.door_name ?? null,
      credentialId: row.credential_ref ? row.credential_ref.replaceAll("-", "") : null,
      decision: row.decision.toUpperCase(),
      reasonCode: row.reason_code,
      source: "issuance",
      offlineGrant: false,
      reviewStatus: "not_required",
      reviewedBy: null,
      rssi: row.rssi_dbm ?? null,
      riskScore: row.risk_score == null ? null : Number(row.risk_score),
    };
  }
  return {
    id: `evt-${row.event_id}`,
    occurredAt: iso(row.occurred_at_device),
    receivedAt: iso(row.received_at_server),
    // How occurredAt was obtained (contracts/offline-sync "Time"). For server_receipt it is the upload time, not
    // the access time, so time-of-day features must skip it (CE score_job, review of PR #38).
    timeSource: row.time_source,
    userId: row.user_id,
    userName: row.user_name ?? null,
    doorId: row.door_id,
    doorName: row.door_name,
    credentialId: row.credential_ref ? row.credential_ref.replaceAll("-", "") : null,
    decision: row.decision.toUpperCase(),
    reasonCode: row.reason_code,
    source: "device",
    seq: Number(row.device_sequence),
    offlineGrant: Boolean(row.offline_review_required) && row.decision === "granted",
    reviewStatus: reviewStatus(row),
    reviewedBy: row.reviewed_by_user_id ?? null,
    rssi: row.rssi_dbm ?? null,
    riskScore: row.risk_score == null ? null : Number(row.risk_score),
  };
}

const eventIdOf = (value) => {
  const match = DOOR_LOG_ID.exec(value);
  return match && isUuid(match[1]) ? match[1] : null;
};

export const isLogId = (value) => eventIdOf(value) !== null || decisionSeqOf(value) !== null;

// filters: { from, to, userId, doorId, decision, source, reviewStatus, minRiskScore } (null = no filter)
async function listLogs(pool, q) {
  const p = params();
  const where = [];
  if (q.minRiskScore == null) {
    if (q.cursor) {
      where.push(`(l.occurred_at_device, l.event_id) < (${p.add(q.cursor.time)}::timestamptz, ${p.add(q.cursor.id)}::uuid)`);
    }
    if (q.from) where.push(`l.occurred_at_device >= ${p.add(q.from)}`);
    if (q.to) where.push(`l.occurred_at_device < ${p.add(q.to)}`);
    if (q.userId) where.push(`l.user_id = ${p.add(q.userId)}`);
    if (q.doorId) where.push(`l.door_id = ${p.add(q.doorId)}`);
    if (q.decision) where.push(`l.decision = ${p.add(q.decision.toLowerCase())}`);
    if (q.source) where.push(`l.source = ${p.add(q.source)}`);
    if (q.reviewStatus) where.push(REVIEW_SQL[q.reviewStatus]);
  }
  let select;
  if (q.minRiskScore == null) {
    const limit = p.add(q.limit + 1);
    select = `WITH candidates AS (${LOG_CANDIDATES}),
       page AS (
         SELECT l.* FROM candidates l ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY l.occurred_at_device DESC, l.event_id DESC LIMIT ${limit}
       )
       SELECT page.*, ${cursorTime("page.occurred_at_device")} AS cursor_time,
              (to_jsonb(d) -> 'ble_id')::bigint AS door_ble_id, d.display_name AS door_name,
              u.display_name AS user_name, COALESCE(er.score, ra.score) AS risk_score
       FROM page
       LEFT JOIN doors d ON d.door_id = page.door_id
       LEFT JOIN users u ON u.user_id = page.user_id
       LEFT JOIN LATERAL (
         SELECT score FROM risk_scores rs WHERE rs.event_id = page.event_id
         ORDER BY rs.scored_at DESC, rs.received_at DESC LIMIT 1
       ) er ON page.source = 'device'
       LEFT JOIN LATERAL (
         SELECT score FROM risk_scores rs WHERE rs.decision_id = page.event_id
         ORDER BY rs.scored_at DESC, rs.received_at DESC LIMIT 1
       ) ra ON page.source = 'issuance'
       ORDER BY page.occurred_at_device DESC, page.event_id DESC`;
  } else {
    const sourceWhere = (source, alias, timeColumn, idColumn) => {
      if (q.source && q.source !== source) return "WHERE false";
      if (source === "issuance" && ["pending", "approved", "flagged"].includes(q.reviewStatus)) return "WHERE false";
      const filters = [];
      if (q.cursor) {
        filters.push(`(${timeColumn}, ${idColumn}) < (${p.add(q.cursor.time)}::timestamptz, ${p.add(q.cursor.id)}::uuid)`);
      }
      if (q.from) filters.push(`${timeColumn} >= ${p.add(q.from)}`);
      if (q.to) filters.push(`${timeColumn} < ${p.add(q.to)}`);
      if (q.userId) filters.push(`${alias}.user_id = ${p.add(q.userId)}`);
      if (q.doorId) filters.push(`${alias}.door_id = ${p.add(q.doorId)}`);
      if (q.decision) filters.push(`${alias}.decision = ${p.add(q.decision.toLowerCase())}`);
      if (q.reviewStatus === "not_required" && source === "device") {
        filters.push(REVIEW_SQL.not_required.replaceAll("l.", `${alias}.`));
      } else if (q.reviewStatus && source === "device") {
        filters.push(REVIEW_SQL[q.reviewStatus].replaceAll("l.", `${alias}.`));
      }
      return filters.length ? `WHERE ${filters.join(" AND ")}` : "";
    };
    const deviceWhere = sourceWhere("device", "e", "e.occurred_at_device", "e.event_id");
    const issuanceWhere = sourceWhere("issuance", "a", "a.evaluated_at", "a.decision_id");
    const minRiskScore = p.add(q.minRiskScore);
    const limit = p.add(q.limit + 1);
    select = `WITH device_page AS MATERIALIZED (
         SELECT 'device'::text AS source, e.event_id, NULL::bigint AS decision_seq, e.door_id, e.device_sequence,
                e.user_id, e.credential_ref, e.decision, e.reason_code, e.occurred_at_device, e.received_at_server,
                e.time_source, e.rssi_dbm, e.offline_review_required, e.reviewed_at, e.reviewed_by_user_id,
                e.review_result, latest.score AS risk_score
         FROM access_events e
         JOIN LATERAL (
           SELECT score FROM risk_scores rs WHERE rs.event_id = e.event_id
           ORDER BY rs.scored_at DESC, rs.received_at DESC LIMIT 1
         ) latest ON latest.score >= ${minRiskScore}::numeric
         ${deviceWhere}
         ORDER BY e.occurred_at_device DESC, e.event_id DESC LIMIT ${limit}
       ),
       issuance_page AS MATERIALIZED (
         SELECT 'issuance'::text AS source, a.decision_id AS event_id, a.decision_seq, a.door_id, NULL::bigint AS device_sequence,
                a.user_id, a.credential_id AS credential_ref, a.decision, a.reason_code, a.evaluated_at AS occurred_at_device,
                a.created_at AS received_at_server, 'server_clock'::text AS time_source, a.client_rssi AS rssi_dbm,
                false AS offline_review_required, NULL::timestamptz AS reviewed_at, NULL::uuid AS reviewed_by_user_id,
                NULL::text AS review_result,
                latest.score AS risk_score
         FROM access_decisions a
         JOIN LATERAL (
           SELECT score FROM risk_scores rs WHERE rs.decision_id = a.decision_id
           ORDER BY rs.scored_at DESC, rs.received_at DESC LIMIT 1
         ) latest ON latest.score >= ${minRiskScore}::numeric
         ${issuanceWhere}
         ORDER BY a.evaluated_at DESC, a.decision_id DESC LIMIT ${limit}
       ),
       page AS (
         SELECT * FROM device_page
         UNION ALL
         SELECT * FROM issuance_page
         ORDER BY occurred_at_device DESC, event_id DESC LIMIT ${limit}
       )
       SELECT page.*, ${cursorTime("page.occurred_at_device")} AS cursor_time,
              (to_jsonb(d) -> 'ble_id')::bigint AS door_ble_id, d.display_name AS door_name,
              u.display_name AS user_name
       FROM page
       LEFT JOIN doors d ON d.door_id = page.door_id
       LEFT JOIN users u ON u.user_id = page.user_id
       ORDER BY page.occurred_at_device DESC, page.event_id DESC`;
  }
  const { rows } = await pool.query(
    select,
    p.values,
  );
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    data: page.map(toApiLog),
    page: {
      limit: q.limit,
      nextCursor: rows.length > q.limit ? encodeCursor(last.cursor_time, last.event_id) : null,
    },
  };
}

const REVIEW_RESULTS = ["approved", "flagged"];
const REVIEW_NOTE_MAX = 500;

// Body of POST /access-logs/{logId}/review: { reviewStatus: "approved" | "flagged", note?: string (<= 500) }.
export function validateReview(body) {
  const details = [];
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw validationFailed([{ field: "body", issue: "must be an object" }]);
  }
  if (!REVIEW_RESULTS.includes(body.reviewStatus)) {
    details.push({ field: "reviewStatus", issue: "must be approved or flagged" });
  }
  if ("note" in body && !(typeof body.note === "string" && [...body.note].length <= REVIEW_NOTE_MAX)) {
    details.push({ field: "note", issue: `must be a string of at most ${REVIEW_NOTE_MAX} characters` });
  }
  rejectUnknown(body, ["reviewStatus", "note"], details);
  if (details.length) throw validationFailed(details);
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;
  return { result: body.reviewStatus, note };
}

const DEVICE_LOG = `${LOG_SELECT} WHERE l.source = 'device' AND l.event_id = $1`;

export function createAccessLogHandlers({ pool }) {
  return {
    actions: {
      // POST /access-logs/{logId}/review (admin only: the router gives service tokens no write scope).
      // An offline grant at the door (ADR-0003) is reviewed once: approved or flagged, with an optional note.
      async review({ id, body, actor }) {
        const eventId = eventIdOf(id);
        const decisionSeq = decisionSeqOf(id);
        if (!eventId && !decisionSeq) throw notFound("Log entry not found");
        const { result, note } = validateReview(body);
        if (decisionSeq) {
          // Credential decisions are made online by the backend: they never need a review.
          const { rowCount } = await pool.query("SELECT 1 FROM access_decisions WHERE decision_seq = $1", [decisionSeq]);
          if (!rowCount) throw notFound("Log entry not found");
          throw conflict("This entry does not require a review");
        }
        await inTransaction(pool, async (client) => {
          const { rows: [row] } = await client.query(
            "SELECT offline_review_required, reviewed_at FROM access_events WHERE event_id = $1 FOR UPDATE",
            [eventId],
          );
          if (!row) throw notFound("Log entry not found");
          if (!row.offline_review_required) throw conflict("This entry does not require a review");
          if (row.reviewed_at) throw conflict("This entry was already reviewed");
          await client.query(
            `UPDATE access_events SET reviewed_at = now(), reviewed_by_user_id = $2, review_result = $3, review_note = $4
             WHERE event_id = $1`,
            [eventId, actor.id, result, note],
          );
          await writeAudit(client, {
            actorUserId: actor.id, action: "access_log.review", entityType: "access_event", entityId: eventId,
            details: { reviewStatus: result, ...(note ? { note } : {}) },
          });
        });
        const { rows } = await pool.query(DEVICE_LOG, [eventId]);
        return { body: toApiLog(rows[0]) };
      },
    },

    async list({ query }) {
      const q = readQuery(query, {
        from: "timestamp",
        to: "timestamp",
        userId: "uuid",
        doorId: "uuid",
        decision: ["GRANTED", "DENIED"],
        source: ["issuance", "device"],
        reviewStatus: ["not_required", "pending", "approved", "flagged"],
        minRiskScore: "number01",
      });
      return { body: await listLogs(pool, q) };
    },

    async get({ id }) {
      const eventId = eventIdOf(id);
      const decisionSeq = decisionSeqOf(id);
      if (!eventId && !decisionSeq) throw notFound("Log entry not found");
      const { rows } = eventId
        ? await pool.query(`${LOG_SELECT} WHERE l.source = 'device' AND l.event_id = $1`, [eventId])
        : await pool.query(`${LOG_SELECT} WHERE l.source = 'issuance' AND l.decision_seq = $1`, [decisionSeq]);
      if (!rows[0]) throw notFound("Log entry not found");
      return { body: toApiLog(rows[0]) };
    },
  };
}

// GET /api/v1/me/access-logs: the caller's own history (mobile Access History screen, SW-T24).
// Any signed-in user; always filtered to the caller. Risk scores and reviewer ids are admin data, so not shown.
export function createMyAccessLogRoute({ pool, authService }) {
  return async function handleMyAccessLogRoute(request, response) {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname.replace(/\/$/, "") !== "/api/v1/me/access-logs") return false;
    try {
      if (request.method !== "GET") throw new ApiError(405, "METHOD_NOT_ALLOWED", "Use GET");
      const auth = await requireAuth(request, authService);
      const q = readQuery(url.searchParams, { from: "timestamp", to: "timestamp" });
      const page = await listLogs(pool, { ...q, userId: auth.user.id });
      for (const log of page.data) {
        log.riskScore = null;
        log.reviewedBy = null;
      }
      sendJson(response, 200, page);
    } catch (error) {
      sendError(response, error);
    }
    return true;
  };
}
