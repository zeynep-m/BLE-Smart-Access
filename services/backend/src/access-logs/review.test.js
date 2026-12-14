// POST /api/v1/access-logs/{logId}/review (issue #115, ADR-0003): an admin approves or flags an offline grant,
// PostgreSQL (migrations up to 0014): $env:TEST_DATABASE_URL="postgres://postgres:postgres@localhost:5432/ble_access"; npm test
// Every list query is scoped to this suite's door: other test files write to the same database in parallel.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { createAdminRoutes } from "../admin-routes.js";
import { createAuth } from "../auth/index.js";
import { createJwtKeys, generateTestKey } from "../auth/jwt.js";
import { hashPassword } from "../auth/passwords.js";
import { createPgAuthStore } from "../auth/pg-store.js";
import { validateReview } from "./access-logs.js";

const url = process.env.TEST_DATABASE_URL;
const PASSWORD = "correct horse battery";

test("validateReview accepts approved/flagged with an optional note of at most 500 characters", () => {
  assert.deepEqual(validateReview({ reviewStatus: "approved" }), { result: "approved", note: null });
  assert.deepEqual(validateReview({ reviewStatus: "flagged", note: "  tailgating?  " }), { result: "flagged", note: "tailgating?" });
  assert.deepEqual(validateReview({ reviewStatus: "approved", note: "   " }), { result: "approved", note: null });
  assert.equal(validateReview({ reviewStatus: "flagged", note: "ü".repeat(500) }).note.length, 500);
  for (const bad of [null, [], "approved", {}, { reviewStatus: "pending" }, { reviewStatus: "APPROVED" },
    { reviewStatus: "approved", note: 5 }, { reviewStatus: "approved", note: "x".repeat(501) },
    { reviewStatus: "approved", reviewedBy: randomUUID() }]) {
    assert.throws(() => validateReview(bad), { status: 400, code: "VALIDATION_FAILED" }, JSON.stringify(bad));
  }
});

describe("offline review of door events (PostgreSQL)", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  let pool;
  let server;
  let baseUrl;
  let adminToken;
  let memberToken;
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const memberId = randomUUID();
  const doorId = randomUUID();
  const deviceId = randomUUID();
  const ev = { approveMe: randomUUID(), flagMe: randomUUID(), race: randomUUID(), online: randomUUID(), denied: randomUUID() };
  let decisionSeq;
  const t = (min) => new Date(Date.UTC(2026, 11, 14, 9, min)).toISOString();

  const call = (method, path, { token = adminToken, body } = {}) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  const review = (eventId, body, options) => call("POST", `/api/v1/access-logs/evt-${eventId}/review`, { body, ...options });
  const ids = (res) => res.body.data.map((l) => l.id);
  const list = (query) => call("GET", `/api/v1/access-logs?doorId=${doorId}&${query}`);

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
    const hash = await hashPassword(PASSWORD);
    await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, display_name, system_role, password_hash) VALUES
       ($1, $3, $3, 'Review Admin', 'admin', $5), ($2, $4, $4, 'Review Member', 'member', $5)`,
      [adminId, memberId, `ra-${tag}@example.com`, `rm-${tag}@example.com`, hash],
    );
    await pool.query("INSERT INTO doors (door_id, display_name) VALUES ($1, $2)", [doorId, `Review door ${tag}`]);
    await pool.query(
      `INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version, key_id)
       VALUES ($1, $2, $3, 'active', 1, 'ce-door-key/v1')`,
      [deviceId, doorId, `RV-${tag}`],
    );
    // Minutes past 09:00: 1-3 offline grants (need review), 4 online grant, 5 offline denial (no review needed).
    const insert = (id, seq, decision, reason, offline, min) => pool.query(
      `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, user_id, decision, reason_code,
         occurred_at_device, offline_review_required)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, doorId, deviceId, seq, memberId, decision, reason, t(min), offline],
    );
    await insert(ev.approveMe, 1, "granted", "OK", true, 1);
    await insert(ev.flagMe, 2, "granted", "OK", true, 2);
    await insert(ev.race, 3, "granted", "OK", true, 3);
    await insert(ev.online, 4, "granted", "OK", false, 4);
    await insert(ev.denied, 5, "denied", "REVOKED", false, 5);
    await pool.query(
      `INSERT INTO risk_scores (risk_score_id, event_id, log_id, model_version, score, label, top_factors, scored_at, scored_by_client)
       VALUES (gen_random_uuid(), $1, $2, 'review-model', 0.91, 'anomalous', '[]', $3, 'ce-risk')`,
      [ev.flagMe, `evt-${ev.flagMe}`, t(6)],
    );
    const { rows } = await pool.query(
      `INSERT INTO access_decisions (decision_id, user_id, door_id, decision, reason_code, evaluated_at)
       VALUES (gen_random_uuid(), $1, $2, 'denied', 'NO_PERMISSION', $3) RETURNING decision_seq`,
      [memberId, doorId, t(7)],
    );
    decisionSeq = Number(rows[0].decision_seq);

    const { authService, handleAuthRoute } = createAuth({
      store: createPgAuthStore(pool), keys: createJwtKeys([generateTestKey("review")]),
    });
    const admin = createAdminRoutes({ authService, pool });
    server = createServer(async (request, response) => {
      if (await handleAuthRoute(request, response)) return;
      if (await admin(request, response)) return;
      response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
    const login = async (email, client) => (await call("POST", "/api/v1/auth/login",
      { token: null, body: { email, password: PASSWORD, client } })).body.accessToken;
    adminToken = await login(`ra-${tag}@example.com`, "dashboard");
    memberToken = await login(`rm-${tag}@example.com`, "mobile");
  });

  after(async () => {
    if (!pool) return;
    await pool.query("DELETE FROM admin_audit_events WHERE actor_user_id = $1", [adminId]);
    await pool.query("DELETE FROM access_decisions WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM access_events WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM door_devices WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM doors WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM refresh_tokens WHERE user_id = ANY($1)", [[adminId, memberId]]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[adminId, memberId]]);
    server?.close();
    await pool.end();
  });

  test("only an admin may review; bad bodies get 400 and change nothing", async () => {
    assert.equal((await review(ev.approveMe, { reviewStatus: "approved" }, { token: null })).status, 401);
    assert.equal((await review(ev.approveMe, { reviewStatus: "approved" }, { token: memberToken })).status, 403);
    for (const body of [{}, { reviewStatus: "pending" }, { reviewStatus: "approved", note: "x".repeat(501) },
      { reviewStatus: "approved", extra: true }, [], "not json"]) {
      const res = await review(ev.approveMe, body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.deepEqual(ids(await list("reviewStatus=pending")), [`evt-${ev.race}`, `evt-${ev.flagMe}`, `evt-${ev.approveMe}`]);
  });

  test("unknown entries get 404; entries that need no review get 409", async () => {
    assert.equal((await review(randomUUID(), { reviewStatus: "approved" })).status, 404);
    assert.equal((await call("POST", "/api/v1/access-logs/dec-999999999999/review", { body: { reviewStatus: "approved" } })).status, 404);
    assert.equal((await call("POST", "/api/v1/access-logs/not-a-log/review", { body: { reviewStatus: "approved" } })).status, 404);
    const decision = await call("POST", `/api/v1/access-logs/dec-${decisionSeq}/review`, { body: { reviewStatus: "approved" } });
    assert.deepEqual([decision.status, decision.body.error.code], [409, "CONFLICT"]);
    assert.equal((await review(ev.online, { reviewStatus: "approved" })).status, 409, "online grant");
    assert.equal((await review(ev.denied, { reviewStatus: "flagged" })).status, 409, "offline-time denial is not an offline grant");
  });

  test("approve and flag: the AccessLog shows the result and the reviewer; each entry is reviewed once", async () => {
    const approved = await review(ev.approveMe, { reviewStatus: "approved", note: "  Known visitor, badge checked. " });
    assert.equal(approved.status, 200);
    assert.deepEqual(
      [approved.body.id, approved.body.reviewStatus, approved.body.reviewedBy, approved.body.offlineGrant],
      [`evt-${ev.approveMe}`, "approved", adminId, true],
    );
    const flagged = await review(ev.flagMe, { reviewStatus: "flagged" });
    assert.deepEqual([flagged.status, flagged.body.reviewStatus, flagged.body.riskScore], [200, "flagged", 0.91]);

    const again = await review(ev.approveMe, { reviewStatus: "flagged" });
    assert.deepEqual([again.status, again.body.error.message], [409, "This entry was already reviewed"]);
    assert.equal((await call("GET", `/api/v1/access-logs/evt-${ev.approveMe}`)).body.reviewStatus, "approved", "unchanged");

    const { rows } = await pool.query(
      "SELECT event_id, review_result, review_note, reviewed_by_user_id FROM access_events WHERE event_id = ANY($1) ORDER BY device_sequence",
      [[ev.approveMe, ev.flagMe]],
    );
    assert.deepEqual(rows.map((r) => [r.review_result, r.review_note, r.reviewed_by_user_id]),
      [["approved", "Known visitor, badge checked.", adminId], ["flagged", null, adminId]]);
    const audit = await pool.query(
      "SELECT entity_id, change_details FROM admin_audit_events WHERE actor_user_id = $1 AND action_code = 'access_log.review' ORDER BY occurred_at",
      [adminId],
    );
    assert.deepEqual(audit.rows.map((r) => [r.entity_id, r.change_details]), [
      [ev.approveMe, { reviewStatus: "approved", note: "Known visitor, badge checked." }],
      [ev.flagMe, { reviewStatus: "flagged" }],
    ]);
  });

  test("two admins reviewing the same entry at once: one wins, the other gets 409", async () => {
    const results = await Promise.all([
      review(ev.race, { reviewStatus: "approved" }),
      review(ev.race, { reviewStatus: "flagged" }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    const winner = results.find((r) => r.status === 200).body.reviewStatus;
    assert.equal((await call("GET", `/api/v1/access-logs/evt-${ev.race}`)).body.reviewStatus, winner);
  });

  test("reviewStatus filter: pending, approved and flagged, on both the normal and the minRiskScore path", async () => {
    const race = (await call("GET", `/api/v1/access-logs/evt-${ev.race}`)).body.reviewStatus;
    const expect = (status) => [ev.race, ev.flagMe, ev.approveMe]
      .filter((id) => ({ [ev.race]: race, [ev.flagMe]: "flagged", [ev.approveMe]: "approved" })[id] === status)
      .map((id) => `evt-${id}`);
    assert.deepEqual(ids(await list("reviewStatus=pending")), []);
    assert.deepEqual(ids(await list("reviewStatus=approved")), expect("approved"));
    assert.deepEqual(ids(await list("reviewStatus=flagged")), expect("flagged"));
    assert.deepEqual(ids(await list("reviewStatus=flagged&minRiskScore=0.9")), [`evt-${ev.flagMe}`]);
    assert.deepEqual(ids(await list("reviewStatus=approved&minRiskScore=0.9")), []);
    assert.deepEqual(ids(await list("reviewStatus=flagged&source=issuance")), []);
    assert.deepEqual(ids(await list("reviewStatus=not_required")), [`dec-${decisionSeq}`, `evt-${ev.denied}`, `evt-${ev.online}`]);
  });

  test("the database refuses a review result without a review or on a row that needs none (migration 0014)", async () => {
    await assert.rejects(
      pool.query("UPDATE access_events SET review_result = 'flagged' WHERE event_id = $1", [ev.online]),
      { code: "23514" },
    );
    await assert.rejects(
      pool.query("UPDATE access_events SET reviewed_at = now(), review_result = 'flagged' WHERE event_id = $1", [ev.online]),
      { code: "23514" },
    );
    await assert.rejects(
      pool.query("UPDATE access_events SET review_note = $2 WHERE event_id = $1", [ev.flagMe, "x".repeat(501)]),
      { code: "23514" },
    );
  });
});
