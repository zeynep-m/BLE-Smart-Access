// SW-T33 risk scores against PostgreSQL (migrations up to 0008):
//   $env:TEST_DATABASE_URL="postgres://postgres:postgres@localhost:5432/ble_access"; npm test
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { createAdminRoutes } from "../admin-routes.js";
import { createAuth } from "../auth/index.js";
import { createJwtKeys, generateTestKey } from "../auth/jwt.js";
import { hashPassword } from "../auth/passwords.js";
import { createPgAuthStore } from "../auth/pg-store.js";
import { createMemoryServiceClientStore } from "../auth/service-clients.js";
import { createClientRateLimiter, createRiskRoutes, validateScores } from "./risk.js";

const url = process.env.TEST_DATABASE_URL;
const PASSWORD = "correct horse battery";
const SECRET = "risk-test-secret-0123456789abcdef";

const score = (logId, extra = {}) => ({
  logId, score: 0.5, label: "suspicious", topFactors: ["unusual time of day"],
  scoredAt: "2026-11-26T10:00:00Z", modelVersion: "iforest-3", ...extra,
});

describe("validateScores (no database)", () => {
  test("accepts the contract shape and rejects bad records with one 400 listing every problem", () => {
    assert.equal(validateScores([score("evt-00000000-0000-4000-8000-000000000001"), score("evt-00000000-0000-4000-8000-000000000002", { topFactors: [] })]).length, 2);
    const error = (() => {
      try {
        validateScores([
          score("evt-00000000-0000-4000-8000-000000000001", { score: 1.2, label: "weird", extra: 1 }),
          score("evt-00000000-0000-4000-8000-000000000002", { topFactors: ["a", "b", "c", "d"], scoredAt: "yesterday", modelVersion: "" }),
          score("evt-00000000-0000-4000-8000-000000000003"), score("evt-00000000-0000-4000-8000-000000000003"),
        ]);
      } catch (e) {
        return e;
      }
    })();
    assert.equal(error.status, 400);
    assert.deepEqual(error.details.map((d) => d.field).sort(), [
      "[0].extra", "[0].label", "[0].score", "[1].modelVersion", "[1].scoredAt", "[1].topFactors", "[3]",
    ]);
    assert.throws(() => validateScores([]), /invalid/);
    assert.throws(() => validateScores(Array.from({ length: 201 }, (_, i) => score(`evt-${randomUUID()}`))), /invalid/);
    assert.throws(() => validateScores([score("evt-00000000-0000-4000-8000-000000000001", { scoredAt: "2999-01-01T00:00:00Z" })]), /invalid/);
  });
});

describe("risk scores (PostgreSQL)", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  let pool;
  let server;
  let baseUrl;
  let adminToken;
  let riskToken;
  let assistantToken;
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const memberId = randomUUID();
  const doorId = randomUUID();
  const deviceId = randomUUID();
  const bleId = 4_000_000_000 + (Number.parseInt(tag, 16) % 200_000_000);
  const eventIds = { 1: randomUUID(), 2: randomUUID(), 3: randomUUID(), 99: randomUUID() };
  const logId = (seq) => `evt-${eventIds[seq]}`;

  async function call(method, path, { body, as, raw } = {}) {
    const headers = { "content-type": "application/json" };
    if (as) headers.authorization = `Bearer ${as}`;
    const response = await fetch(baseUrl + path, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
    const hash = await hashPassword(PASSWORD);
    await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, display_name, system_role, password_hash) VALUES
       ($1, $3, $3, 'Risk Admin', 'admin', $5), ($2, $4, $4, 'Risk Member', 'member', $5)`,
      [adminId, memberId, `risk-admin-${tag}@example.com`, `risk-member-${tag}@example.com`, hash],
    );
    await pool.query("INSERT INTO doors (door_id, display_name, ble_id) VALUES ($1, $2, $3)", [doorId, `Risk door ${tag}`, bleId]);
    await pool.query(
      `INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version, key_id)
       VALUES ($1, $2, $3, 'active', 1, 'ce-door-key/v2')`,
      [deviceId, doorId, `RSK-${tag}`],
    );
    // seq 1 granted online, 2 denied far away (from before a reboot: receipt time), 3 granted offline (needs review)
    await pool.query(
      `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, user_id, decision, reason_code,
         occurred_at_device, rssi_dbm, offline_review_required, time_source) VALUES
       ($4, $1, $2, 1, $3, 'granted', 'OK', '2026-11-25T08:00:00Z', -60, false, 'device_uptime'),
       ($5, $1, $2, 2, $3, 'denied', 'TOO_FAR', '2026-11-25T09:00:00Z', -91, false, 'server_receipt'),
       ($6, $1, $2, 3, $3, 'granted', 'OK', '2026-11-25T23:30:00Z', -58, true, 'device_uptime')`,
      [doorId, deviceId, memberId, eventIds[1], eventIds[2], eventIds[3]],
    );

    const services = createMemoryServiceClientStore();
    const secretHash = await hashPassword(SECRET);
    services.add({ clientId: "ce-risk", secretHash });
    services.add({ clientId: "ce-assistant", secretHash });
    const { authService, serviceTokens, handleAuthRoute } = createAuth({
      store: createPgAuthStore(pool), serviceStore: services, keys: createJwtKeys([generateTestKey("risk")]),
    });
    const handleRisk = createRiskRoutes({ pool, authService, serviceTokens, limit: createClientRateLimiter({ max: 20, windowMs: 60_000 }) });
    const handleAdmin = createAdminRoutes({ authService, serviceTokens, pool });
    server = createServer(async (request, response) => {
      if (await handleAuthRoute(request, response)) return;
      if (await handleRisk(request, response)) return;
      if (await handleAdmin(request, response)) return;
      response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
    adminToken = (await call("POST", "/api/v1/auth/login", {
      body: { email: `risk-admin-${tag}@example.com`, password: PASSWORD, client: "dashboard" },
    })).body.accessToken;
    const serviceToken = async (clientId) =>
      (await call("POST", "/api/v1/auth/service-token", { body: { clientId, clientSecret: SECRET } })).body.accessToken;
    riskToken = await serviceToken("ce-risk");
    assistantToken = await serviceToken("ce-assistant");
  });

  after(async () => {
    if (!pool) return;
    await pool.query("DELETE FROM access_events WHERE door_id = $1", [doorId]); // cascades to risk_scores
    await pool.query("DELETE FROM access_decisions WHERE door_id = $1", [doorId]); // and these too
    await pool.query("DELETE FROM door_devices WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM doors WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM refresh_tokens WHERE user_id = ANY($1)", [[adminId, memberId]]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[adminId, memberId]]);
    server?.close();
    await pool.end();
  });

  test("only a ce-risk token with risk:write may write (401 without, 403 for ce-assistant or an admin)", async () => {
    const body = [score(logId(1))];
    assert.equal((await call("POST", "/api/v1/risk/scores", { body })).status, 401);
    assert.equal((await call("POST", "/api/v1/risk/scores", { body, as: assistantToken })).status, 403);
    assert.equal((await call("POST", "/api/v1/risk/scores", { body, as: adminToken })).status, 401);
  });

  test("stores known logs, rejects unknown ones individually", async () => {
    const res = await call("POST", "/api/v1/risk/scores", {
      as: riskToken,
      body: [
        score(logId(1), { score: 0.0434, label: "normal", topFactors: [] }),
        score(logId(2), { score: 0.62 }),
        score(logId(3), { score: 0.91, label: "anomalous", topFactors: ["unusual time of day", "offline grant"] }),
        score(logId(99)),
        score("dec-999999999999999"),
      ],
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      stored: 3,
      rejected: [{ logId: logId(99), reason: "UNKNOWN_LOG" }, { logId: "dec-999999999999999", reason: "UNKNOWN_LOG" }],
    });
    const { rows } = await pool.query(
      `SELECT log_id, score::text, label, top_factors, scored_by_client FROM risk_scores r
       JOIN access_events e USING (event_id) WHERE e.door_id = $1 ORDER BY e.device_sequence`,
      [doorId],
    );
    assert.deepEqual(rows.map((r) => [r.log_id, r.score, r.label]), [
      [logId(1), "0.043", "normal"], [logId(2), "0.620", "suspicious"], [logId(3), "0.910", "anomalous"],
    ]);
    assert.ok(rows.every((r) => r.scored_by_client === "ce-risk"));
  });

  test("same (logId, modelVersion) again replaces the score; a new model version adds one", async () => {
    let res = await call("POST", "/api/v1/risk/scores", {
      as: riskToken, body: [score(logId(2), { score: 0.81, label: "anomalous", scoredAt: "2026-11-26T11:00:00Z" })],
    });
    assert.deepEqual(res.body, { stored: 1, rejected: [] });
    res = await call("POST", "/api/v1/risk/scores", {
      as: riskToken, body: [score(logId(2), { score: 0.2, label: "normal", modelVersion: "iforest-4", scoredAt: "2026-11-26T12:00:00Z" })],
    });
    assert.equal(res.body.stored, 1);
    const { rows } = await pool.query(
      `SELECT model_version, score::text FROM risk_scores WHERE log_id = $1 ORDER BY model_version`, [logId(2)]);
    assert.deepEqual(rows.map((r) => [r.model_version, r.score]), [["iforest-3", "0.810"], ["iforest-4", "0.200"]]);
  });

  test("a late retry of an older score never replaces a newer one (STALE_SCORE); the same scoredAt again is fine", async () => {
    // logId(2) / iforest-3 is 0.81 scored at 11:00 (test above).
    let res = await call("POST", "/api/v1/risk/scores", {
      as: riskToken,
      body: [
        score(logId(2), { score: 0.1, label: "normal", scoredAt: "2026-11-26T10:30:00Z" }),
        score(logId(1), { score: 0.0434, label: "normal", topFactors: [], scoredAt: "2026-11-26T10:00:00Z" }),
      ],
    });
    assert.deepEqual(res.body, { stored: 1, rejected: [{ logId: logId(2), reason: "STALE_SCORE" }] });
    res = await call("POST", "/api/v1/risk/scores", {
      as: riskToken, body: [score(logId(2), { score: 0.81, label: "anomalous", scoredAt: "2026-11-26T11:00:00Z" })],
    });
    assert.deepEqual(res.body, { stored: 1, rejected: [] }, "a retry with the same scoredAt is idempotent");
    // Two writers racing: the newer one wins whatever order they commit in.
    await Promise.all([
      call("POST", "/api/v1/risk/scores", { as: riskToken, body: [score(logId(3), { score: 0.5, scoredAt: "2026-11-26T09:00:00Z" })] }),
      call("POST", "/api/v1/risk/scores", { as: riskToken, body: [score(logId(3), { score: 0.91, label: "anomalous", topFactors: ["unusual time of day", "offline grant"], scoredAt: "2026-11-26T10:00:00Z" })] }),
    ]);
    const { rows } = await pool.query(
      "SELECT log_id, score::text, scored_at FROM risk_scores WHERE model_version = 'iforest-3' AND log_id = ANY($1) ORDER BY log_id",
      [[logId(2), logId(3)]],
    );
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.log_id, [r.score, r.scored_at.toISOString()]])), {
      [logId(2)]: ["0.810", "2026-11-26T11:00:00.000Z"],
      [logId(3)]: ["0.910", "2026-11-26T10:00:00.000Z"],
    });
  });

  test("bad bodies: not an array, too large, invalid record (nothing stored)", async () => {
    assert.equal((await call("POST", "/api/v1/risk/scores", { as: riskToken, body: { scores: [] } })).status, 400);
    const big = `[${" ".repeat(300 * 1024)}]`;
    assert.equal((await call("POST", "/api/v1/risk/scores", { as: riskToken, raw: big })).status, 413);
    const bad = await call("POST", "/api/v1/risk/scores", { as: riskToken, body: [score(logId(1), { score: 0.99 }), score(logId(3), { score: -1 })] });
    assert.equal(bad.status, 400);
    const { rows } = await pool.query("SELECT score::text FROM risk_scores WHERE log_id = $1", [logId(1)]);
    assert.equal(rows[0].score, "0.043", "the valid record in a rejected batch was not stored");
  });

  test("GET /risk/scores: dashboard admin only, latest score per event, highest first, filters and paging", async () => {
    assert.equal((await call("GET", "/api/v1/risk/scores", { as: riskToken })).status, 401);
    const base = `/api/v1/risk/scores?doorId=${doorId}`;
    let res = await call("GET", base, { as: adminToken });
    assert.equal(res.status, 200);
    // default minScore 0.7: seq 3 (0.91); seq 2's latest score is iforest-4 = 0.2
    assert.deepEqual(res.body.data.map((s) => [s.logId, s.score]), [[logId(3), 0.91]]);
    assert.deepEqual(Object.keys(res.body.data[0]).sort(), ["label", "logId", "modelVersion", "score", "scoredAt", "topFactors"]);
    res = await call("GET", `${base}&minScore=0&limit=2`, { as: adminToken });
    assert.deepEqual(res.body.data.map((s) => s.logId), [logId(3), logId(2)]);
    const next = await call("GET", `${base}&minScore=0&limit=2&cursor=${res.body.page.nextCursor}`, { as: adminToken });
    assert.deepEqual(next.body.data.map((s) => [s.logId, s.score]), [[logId(1), 0.043]]);
    assert.equal(next.body.page.nextCursor, null);
    res = await call("GET", `${base}&minScore=0&from=2026-11-25T08:30:00Z&to=2026-11-25T10:00:00Z`, { as: adminToken });
    assert.deepEqual(res.body.data.map((s) => s.logId), [logId(2)]);
    assert.equal((await call("GET", `${base}&minScore=2`, { as: adminToken })).status, 400);
    assert.equal((await call("GET", `${base}&cursor=nope`, { as: adminToken })).status, 400);
    // Cursors that look right but would fail in the database cast are 400, not 500.
    const cursor = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    for (const bad of [{ s: "0.5", i: "-".repeat(36) }, { s: "0.5", i: "z".repeat(36) }, { s: "1.5", i: randomUUID() }, { s: 0.5, i: randomUUID() }]) {
      const r = await call("GET", `${base}&cursor=${cursor(bad)}`, { as: adminToken });
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(r.body.error.details[0].field, "cursor");
    }
    for (const bad of [{ t: "2026-11-25T09:00:00.000000Z", i: "-".repeat(36) }, { t: "2026-02-30T00:00:00Z", i: randomUUID() }, { t: "2026-11-25T24:00:00Z", i: randomUUID() }]) {
      const r = await call("GET", `/api/v1/access-logs?doorId=${doorId}&cursor=${cursor(bad)}`, { as: adminToken });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    for (const bad of ["2026-02-30T00:00:00Z", "2026-04-31T00:00:00Z", "2026-11-25T24:00:00Z", "0000-01-01T00:00:00Z"]) {
      assert.equal((await call("GET", `${base}&from=${bad}`, { as: adminToken })).status, 400, bad);
      assert.equal((await call("GET", `/api/v1/access-logs?to=${bad}`, { as: adminToken })).status, 400, bad);
    }
  });

  test("access logs show rssi, offline grant, review status and the latest risk score; CE can read them", async () => {
    const res = await call("GET", `/api/v1/access-logs?doorId=${doorId}`, { as: assistantToken });
    assert.equal(res.status, 200);
    const bySeq = Object.fromEntries(res.body.data.map((l) => [l.seq, l]));
    assert.deepEqual(
      [1, 2, 3].map((s) => [bySeq[s].rssi, bySeq[s].offlineGrant, bySeq[s].reviewStatus, bySeq[s].riskScore]),
      [[-60, false, "not_required", 0.043], [-91, false, "not_required", 0.2], [-58, true, "pending", 0.91]],
    );
    assert.deepEqual([1, 2, 3].map((s) => bySeq[s].timeSource), ["device_uptime", "server_receipt", "device_uptime"]);
    const risky = await call("GET", `/api/v1/access-logs?doorId=${doorId}&minRiskScore=0.5`, { as: adminToken });
    assert.deepEqual(risky.body.data.map((l) => l.seq), [3]);
    const pending = await call("GET", `/api/v1/access-logs?doorId=${doorId}&reviewStatus=pending`, { as: adminToken });
    assert.deepEqual(pending.body.data.map((l) => l.seq), [3]);
  });

  // Review of PR #61: dec-<n> entries are in the access logs, so the risk job can score them.
  test("credential decisions (dec-<n>) can be scored and show in the access logs, the score list and the filters", async () => {
    const { rows } = await pool.query(
      `INSERT INTO access_decisions (decision_id, user_id, door_id, decision, reason_code, evaluated_at)
       VALUES (gen_random_uuid(), $1, $2, 'denied', 'OUTSIDE_SCHEDULE', '2026-11-25T22:00:00Z') RETURNING decision_seq`,
      [memberId, doorId],
    );
    const dec = `dec-${rows[0].decision_seq}`;
    const write = await call("POST", "/api/v1/risk/scores", { as: riskToken, body: [score(dec, { score: 0.88, label: "anomalous" })] });
    assert.deepEqual(write.body, { stored: 1, rejected: [] });
    // Again with the same model version: replaced, not added.
    await call("POST", "/api/v1/risk/scores", { as: riskToken, body: [score(dec, { score: 0.86, label: "anomalous" })] });
    const stored = await pool.query(
      "SELECT event_id, score::text FROM risk_scores r JOIN access_decisions a USING (decision_id) WHERE a.decision_seq = $1",
      [rows[0].decision_seq],
    );
    assert.deepEqual(stored.rows, [{ event_id: null, score: "0.860" }]);

    const one = await call("GET", `/api/v1/access-logs/${dec}`, { as: adminToken });
    assert.deepEqual([one.body.source, one.body.riskScore, one.body.timeSource], ["issuance", 0.86, "server_clock"]);
    const risky = await call("GET", `/api/v1/access-logs?doorId=${doorId}&minRiskScore=0.5`, { as: adminToken });
    assert.deepEqual(risky.body.data.map((l) => l.id), [logId(3), dec]); // newest first: 23:30, 22:00
    const list = await call("GET", `/api/v1/risk/scores?doorId=${doorId}&minScore=0.8&from=2026-11-25T21:00:00Z&to=2026-11-25T23:00:00Z`, { as: adminToken });
    assert.deepEqual(list.body.data.map((s) => [s.logId, s.score]), [[dec, 0.86]]);
  });

  test("dec- ids past PostgreSQL's bigint are unknown logs, not a database error (review of #50)", async () => {
    const huge = ["dec-9223372036854775808", "dec-99999999999999999999", "dec-0", "dec-007"];
    const res = await call("POST", "/api/v1/risk/scores", {
      as: riskToken, body: [...huge.map((id) => score(id)), score(logId(1), { score: 0.0434, label: "normal", topFactors: [] })],
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { stored: 1, rejected: huge.map((logId) => ({ logId, reason: "UNKNOWN_LOG" })) });
    for (const id of ["dec-9223372036854775808", "dec-9223372036854775807", "dec-99999999999999999999"]) {
      assert.equal((await call("GET", `/api/v1/access-logs/${id}`, { as: adminToken })).status, 404, id);
    }
  });

  test("device replacement: the same bleId and seq on the new device is a different log, scored on its own", async () => {
    // Review of #36/#50: door-<bleId>-<seq> repeated after a device swap. Log ids are evt-<event_id> now.
    const newDevice = randomUUID();
    const newEvent = randomUUID();
    await pool.query("UPDATE door_devices SET device_status = 'revoked' WHERE device_id = $1", [deviceId]);
    await pool.query(
      `INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version, key_id)
       VALUES ($1, $2, $3, 'active', 1, 'ce-door-key/v2')`,
      [newDevice, doorId, `RSK2-${tag}`],
    );
    await pool.query(
      `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, user_id, decision, reason_code,
         occurred_at_device, rssi_dbm, offline_review_required)
       VALUES ($1, $2, $3, 1, $4, 'granted', 'OK', '2026-11-26T08:00:00Z', -61, false)`,
      [newEvent, doorId, newDevice, memberId],
    );
    const res = await call("POST", "/api/v1/risk/scores", {
      as: riskToken, body: [score(`evt-${newEvent}`, { score: 0.77, label: "anomalous", scoredAt: "2026-11-26T12:30:00Z" })],
    });
    assert.deepEqual(res.body, { stored: 1, rejected: [] });
    const logs = await call("GET", `/api/v1/access-logs?doorId=${doorId}`, { as: adminToken });
    const seq1 = logs.body.data.filter((l) => l.seq === 1).map((l) => [l.id, l.riskScore]);
    assert.deepEqual(seq1.sort(), [[logId(1), 0.043], [`evt-${newEvent}`, 0.77]].sort(), "each seq-1 event keeps its own score");
  });

  test("more than the per-client limit in a minute gives 429", async () => {
    const check = createClientRateLimiter({ max: 2, windowMs: 60_000 }, () => 0);
    check("ce-risk");
    check("ce-risk");
    assert.throws(() => check("ce-risk"), (e) => e.status === 429 && e.headers["retry-after"] === "60");
  });
});
