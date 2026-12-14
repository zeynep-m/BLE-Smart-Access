// Credential decisions (SW-T13, access_decisions) in GET /access-logs and GET /me/access-logs, PostgreSQL
// (migrations up to 0011): $env:TEST_DATABASE_URL="postgres://postgres:postgres@localhost:5432/ble_access"; npm test
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { createAdminRoutes } from "../admin-routes.js";
import { createAuth } from "../auth/index.js";
import { createJwtKeys, generateTestKey } from "../auth/jwt.js";
import { hashPassword } from "../auth/passwords.js";
import { createPgAuthStore } from "../auth/pg-store.js";
import { createMyAccessLogRoute } from "./access-logs.js";

const url = process.env.TEST_DATABASE_URL;
const PASSWORD = "correct horse battery";

describe("credential decisions in the access logs (PostgreSQL)", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  let pool;
  let server;
  let baseUrl;
  let adminToken;
  let memberToken;
  let otherToken;
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const memberId = randomUUID();
  const otherId = randomUUID();
  const doorId = randomUUID();
  const deviceId = randomUUID();
  const tieDoorId = randomUUID();
  const tieDeviceId = randomUUID();
  const tieEventId = "11111111-1111-4111-8111-111111111111";
  const tieDecisionId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const ble = 3_200_000_000 + (Number.parseInt(tag, 16) % 100_000_000);
  const doorEvent = randomUUID();
  const credential = randomUUID();
  const seqs = {};
  const decisionIds = {};
  const t = (min) => new Date(Date.UTC(2026, 10, 29, 10, min)).toISOString();

  const get = (path, token = adminToken) =>
    fetch(`${baseUrl}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })
      .then(async (r) => ({ status: r.status, body: await r.json() }));
  const ids = (page) => page.data.map((l) => l.id);

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
    const hash = await hashPassword(PASSWORD);
    await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, display_name, system_role, password_hash) VALUES
       ($1, $4, $4, 'Log Admin', 'admin', $7), ($2, $5, $5, 'Log Member', 'member', $7), ($3, $6, $6, 'Log Other', 'member', $7)`,
      [adminId, memberId, otherId, `la-${tag}@example.com`, `lm-${tag}@example.com`, `lo-${tag}@example.com`, hash],
    );
    await pool.query("INSERT INTO doors (door_id, display_name, ble_id) VALUES ($1, $2, $3)", [doorId, `Log door ${tag}`, ble]);
    await pool.query("INSERT INTO doors (door_id, display_name) VALUES ($1, $2)", [tieDoorId, `Tie door ${tag}`]);
    await pool.query(
      `INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version, key_id)
       VALUES ($1, $2, $3, 'active', 1, 'ce-door-key/v1'), ($4, $5, $6, 'active', 1, 'ce-door-key/v1')`,
      [deviceId, doorId, `LG-${tag}`, tieDeviceId, tieDoorId, `LT-${tag}`],
    );
    // Timeline (minutes past 10:00): 1 member denied, 2 member granted (credential), 3 door event of that credential,
    // 4 other user denied, 5 unknown door (no door, no user name needed).
    const decision = (key, userId, door, decisionText, reason, min, cred = null, rssi = null) =>
      pool.query(
        `INSERT INTO access_decisions (decision_id, user_id, door_id, decision, reason_code, credential_id, evaluated_at, client_rssi)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7) RETURNING decision_seq, decision_id`,
        [userId, door, decisionText, reason, cred, t(min), rssi],
      ).then((r) => {
        seqs[key] = Number(r.rows[0].decision_seq);
        decisionIds[key] = r.rows[0].decision_id;
      });
    await decision("denied", memberId, doorId, "denied", "OUTSIDE_SCHEDULE", 1, null, -70);
    await decision("granted", memberId, doorId, "granted", "OK", 2, credential, -58);
    await pool.query(
      `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, user_id, credential_ref, decision, reason_code,
         occurred_at_device, rssi_dbm, offline_review_required)
       VALUES ($6, $1, $2, 1, $3, $4, 'granted', 'OK', $5, -61, false)`,
      [doorId, deviceId, memberId, credential, t(3), doorEvent],
    );
    await pool.query(
       `INSERT INTO risk_scores
          (risk_score_id, event_id, decision_id, log_id, model_version, score, label, top_factors, scored_at, scored_by_client)
        VALUES
          (gen_random_uuid(), NULL, $1, $2, 'old-model', 0.1, 'normal', '[]', $4, 'ce-risk'),
          (gen_random_uuid(), NULL, $1, $2, 'new-model', 0.9, 'anomalous', '[]', $5, 'ce-risk'),
          (gen_random_uuid(), $3, NULL, $6, 'event-model', 0.7, 'suspicious', '[]', $7, 'ce-risk')`,
       [decisionIds.granted, `dec-${seqs.granted}`, doorEvent, t(1), t(4), `evt-${doorEvent}`, t(5)],
    );
    await pool.query(
      `INSERT INTO risk_scores
          (risk_score_id, decision_id, log_id, model_version, score, label, top_factors, scored_at, scored_by_client)
        VALUES
          (gen_random_uuid(), $1, $2, 'older-high-model', 0.95, 'anomalous', '[]', $3, 'ce-risk'),
          (gen_random_uuid(), $1, $2, 'latest-low-model', 0.7, 'suspicious', '[]', $4, 'ce-risk')`,
      [decisionIds.denied, `dec-${seqs.denied}`, t(1), t(2)],
    );
    await decision("other", otherId, doorId, "denied", "NO_PERMISSION", 4);
    await decision("unknownDoor", memberId, null, "denied", "DOOR_UNKNOWN", 5);
    const { rows: [tieDecision] } = await pool.query(
       `INSERT INTO access_decisions (decision_id, user_id, door_id, decision, reason_code, evaluated_at)
        VALUES ($1, NULL, NULL, 'denied', 'DOOR_UNKNOWN', $2) RETURNING decision_seq`,
       [tieDecisionId, t(10)],
    );
    seqs.tie = Number(tieDecision.decision_seq);
    await pool.query(
       `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, decision, reason_code, occurred_at_device, time_source)
        VALUES ($1, $2, $3, 1, 'denied', 'DOOR_UNKNOWN', $4, 'device_uptime')`,
       [tieEventId, tieDoorId, tieDeviceId, t(10)],
    );
    await pool.query(
      `INSERT INTO risk_scores
         (risk_score_id, event_id, log_id, model_version, score, label, top_factors, scored_at, scored_by_client)
       VALUES (gen_random_uuid(), $1, $2, 'tie-event-model', 0.85, 'anomalous', '[]', $3, 'ce-risk')`,
      [tieEventId, `evt-${tieEventId}`, t(9)],
    );

    const { authService, handleAuthRoute } = createAuth({
      store: createPgAuthStore(pool), keys: createJwtKeys([generateTestKey("logs")]),
    });
    const admin = createAdminRoutes({ authService, pool });
    const mine = createMyAccessLogRoute({ pool, authService });
    server = createServer(async (request, response) => {
      if (await handleAuthRoute(request, response)) return;
      if (await mine(request, response)) return;
      if (await admin(request, response)) return;
      response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
    const login = async (email, client) => (await (await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD, client }),
    })).json()).accessToken;
    adminToken = await login(`la-${tag}@example.com`, "dashboard");
    memberToken = await login(`lm-${tag}@example.com`, "mobile");
    otherToken = await login(`lo-${tag}@example.com`, "mobile");
  });

  after(async () => {
    if (!pool) return;
    const users = [adminId, memberId, otherId];
    await pool.query("DELETE FROM access_decisions WHERE user_id = ANY($1) OR decision_id = $2", [users, tieDecisionId]);
    await pool.query("DELETE FROM access_events WHERE door_id = ANY($1)", [[doorId, tieDoorId]]);
    await pool.query("DELETE FROM door_devices WHERE door_id = ANY($1)", [[doorId, tieDoorId]]);
    await pool.query("DELETE FROM doors WHERE door_id = ANY($1)", [[doorId, tieDoorId]]);
    await pool.query("DELETE FROM refresh_tokens WHERE user_id = ANY($1)", [users]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [users]);
    server?.close();
    await pool.end();
  });

  test("admin list mixes decisions and door events, newest first, in the AccessLog shape", async () => {
    const res = await get(`/api/v1/access-logs?userId=${memberId}`);
    assert.equal(res.status, 200);
    assert.deepEqual(ids(res.body), [`dec-${seqs.unknownDoor}`, `evt-${doorEvent}`, `dec-${seqs.granted}`, `dec-${seqs.denied}`]);
    const granted = res.body.data[2];
    assert.deepEqual(granted, {
      id: `dec-${seqs.granted}`, occurredAt: t(2), receivedAt: granted.receivedAt, timeSource: "server_clock", userId: memberId, userName: "Log Member",
      doorId, doorName: `Log door ${tag}`, credentialId: credential.replaceAll("-", ""), decision: "GRANTED", reasonCode: "OK",
      source: "issuance", offlineGrant: false, reviewStatus: "not_required", reviewedBy: null, rssi: -58, riskScore: 0.9,
    });
    assert.equal(res.body.data[1].riskScore, 0.7);
    assert.ok(!("seq" in granted), "seq is for door events only");
    // The same credential links the decision and the door event.
    assert.equal(res.body.data[1].credentialId, granted.credentialId);
    const unknown = res.body.data[0];
    assert.deepEqual([unknown.doorId, unknown.doorName, unknown.reasonCode], [null, null, "DOOR_UNKNOWN"]);
  });

  test("filters work across both sources, and paging crosses from one source to the other", async () => {
    const q = `/api/v1/access-logs?doorId=${doorId}`;
    assert.deepEqual(ids((await get(`${q}&source=issuance`)).body), [`dec-${seqs.other}`, `dec-${seqs.granted}`, `dec-${seqs.denied}`]);
    assert.deepEqual(ids((await get(`${q}&source=device`)).body), [`evt-${doorEvent}`]);
    assert.deepEqual(ids((await get(`${q}&decision=GRANTED`)).body), [`evt-${doorEvent}`, `dec-${seqs.granted}`]);
    assert.deepEqual(ids((await get(`${q}&from=${t(2)}&to=${t(4)}`)).body), [`evt-${doorEvent}`, `dec-${seqs.granted}`]);
    assert.deepEqual(ids((await get(`${q}&reviewStatus=pending`)).body), []);
    assert.deepEqual(ids((await get(`${q}&minRiskScore=0.8`)).body), [`dec-${seqs.granted}`]);
    // Scoped to this suite's doors / time window: other test files write to the same database in parallel.
    assert.deepEqual(ids((await get(`/api/v1/access-logs?doorId=${tieDoorId}&source=device&minRiskScore=0.8`)).body), [`evt-${tieEventId}`]);
    assert.deepEqual(ids((await get(`${q}&source=issuance&minRiskScore=0.8`)).body), [`dec-${seqs.granted}`]);
    const riskSeen = [];
    let riskCursor = null;
    do {
      const page = (await get(`/api/v1/access-logs?from=${t(0)}&to=${t(11)}&minRiskScore=0.8&limit=1${riskCursor ? `&cursor=${riskCursor}` : ""}`)).body;
      riskSeen.push(...ids(page));
      riskCursor = page.page.nextCursor;
    } while (riskCursor);
    assert.deepEqual(riskSeen, [`evt-${tieEventId}`, `dec-${seqs.granted}`]);
    const seen = [];
    let cursor = null;
    do {
      const page = (await get(`${q}&limit=1${cursor ? `&cursor=${cursor}` : ""}`)).body;
      seen.push(...ids(page));
      cursor = page.page.nextCursor;
    } while (cursor);
    assert.deepEqual(seen, [`dec-${seqs.other}`, `evt-${doorEvent}`, `dec-${seqs.granted}`, `dec-${seqs.denied}`]);
  });

  test("keyset pagination uses the UUID tie-breaker across log sources", async () => {
    const query = `/api/v1/access-logs?from=${t(10)}&to=${t(11)}&limit=1`;
    const first = (await get(query)).body;
    assert.deepEqual(ids(first), [`dec-${seqs.tie}`]);
    assert.ok(first.page.nextCursor);
    const second = (await get(`${query}&cursor=${first.page.nextCursor}`)).body;
    assert.deepEqual(ids(second), [`evt-${tieEventId}`]);
    assert.equal(second.page.nextCursor, null);
  });

  test("get one decision by dec-<n>; unknown ones give 404", async () => {
    const one = await get(`/api/v1/access-logs/dec-${seqs.denied}`);
    assert.equal(one.status, 200);
    assert.deepEqual([one.body.id, one.body.reasonCode, one.body.rssi], [`dec-${seqs.denied}`, "OUTSIDE_SCHEDULE", -70]);
    assert.equal((await get("/api/v1/access-logs/dec-999999999999")).status, 404);
    assert.equal((await get(`/api/v1/access-logs/evt-${doorEvent}`)).body.source, "device");
  });

  test("GET /me/access-logs: any signed-in user, only their own entries, no admin fields", async () => {
    assert.equal((await get("/api/v1/me/access-logs", null)).status, 401);
    const mine = await get("/api/v1/me/access-logs", memberToken);
    assert.equal(mine.status, 200);
    assert.deepEqual(ids(mine.body), [`dec-${seqs.unknownDoor}`, `evt-${doorEvent}`, `dec-${seqs.granted}`, `dec-${seqs.denied}`]);
    assert.ok(mine.body.data.every((l) => l.userId === memberId && l.riskScore === null && l.reviewedBy === null));
    assert.deepEqual(ids((await get("/api/v1/me/access-logs", otherToken)).body), [`dec-${seqs.other}`]);
    assert.deepEqual(ids((await get(`/api/v1/me/access-logs?limit=2&from=${t(2)}`, memberToken)).body),
      [`dec-${seqs.unknownDoor}`, `evt-${doorEvent}`]);
    // Only time and paging filters; a userId in the query is ignored, so nobody can read someone else's history.
    assert.deepEqual(ids((await get(`/api/v1/me/access-logs?userId=${otherId}`, memberToken)).body), ids(mine.body));
    assert.equal((await get("/api/v1/me/access-logs?limit=0", memberToken)).status, 400);
    assert.deepEqual(ids((await get("/api/v1/me/access-logs", adminToken)).body), []);
  });
});
