// SW-T32 live log stream against PostgreSQL (migrations up to 0011):
//   $env:TEST_DATABASE_URL="postgres://postgres:postgres@localhost:5432/ble_access"; npm test
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { createAuth } from "../auth/index.js";
import { createJwtKeys, generateTestKey } from "../auth/jwt.js";
import { hashPassword } from "../auth/passwords.js";
import { createPgAuthStore } from "../auth/pg-store.js";
import { createLogStream, pgListener } from "./stream.js";

const url = process.env.TEST_DATABASE_URL;
const PASSWORD = "correct horse battery";

// Reads an SSE response and returns a function that waits for the next event matching `want`.
function reader(response) {
  const decoder = new TextDecoder();
  const events = [];
  const waiters = [];
  let buffer = "";
  let closed = false;
  (async () => {
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const event = { comments: [] };
        for (const line of block.split("\n")) {
          if (line.startsWith(":")) event.comments.push(line.slice(1).trim());
          else if (line.startsWith("event: ")) event.event = line.slice(7);
          else if (line.startsWith("data: ")) event.data = JSON.parse(line.slice(6));
        }
        events.push(event);
        waiters.splice(0).forEach((w) => w());
      }
    }
    closed = true;
    waiters.splice(0).forEach((w) => w());
  })().catch(() => {
    closed = true;
  });
  return {
    events,
    get closed() {
      return closed;
    },
    async next(want, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const index = events.findIndex(want);
        if (index >= 0) return events.splice(index, 1)[0];
        if (closed) throw new Error("stream closed");
        if (Date.now() > deadline) throw new Error("timed out waiting for event");
        await new Promise((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 50);
        });
      }
    },
  };
}

// Review of #52 (listener outages): a controllable fake listener, no database needed.
describe("live log stream: listener outages (no database)", () => {
  test("a lost listener sends resync and closes every stream; new streams get 503 until it is back", async () => {
    const hooks = {};
    const listen = async (onPayload, { onReady, onLost }) => {
      Object.assign(hooks, { onPayload, onReady, onLost });
      onReady();
      return async () => {};
    };
    const user = { id: randomUUID() };
    const authService = { authenticate: async () => ({ user, claims: { client: "dashboard", role: "admin", exp: Math.floor(Date.now() / 1000) + 900 } }) };
    const stream = createLogStream({ pool: null, authService, listen, heartbeatMs: 60_000 });
    const server = createServer(async (request, response) => {
      if (!(await stream.handleStreamRoute(request, response))) response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    const at = `http://localhost:${server.address().port}/api/v1/access-logs/stream?access_token=x`;
    try {
      const first = await fetch(at);
      assert.equal(first.status, 200);
      const events = reader(first);
      assert.ok((await events.next((e) => e.event === "ready")).data.connectedAt);
      hooks.onLost();
      assert.deepEqual((await events.next((e) => e.event === "resync")).data, { reason: "LISTENER_LOST" });
      const deadline = Date.now() + 2000;
      while (!events.closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      assert.ok(events.closed, "the stream is closed so the dashboard reconnects and reloads");
      assert.equal(stream.clients.size, 0);
      const during = await fetch(at);
      assert.equal(during.status, 503);
      assert.equal(during.headers.get("retry-after"), "5");
      hooks.onReady();
      const after = await fetch(at);
      assert.equal(after.status, 200);
      await reader(after).next((e) => e.event === "ready");
    } finally {
      await stream.stop();
      server.close();
    }
  });
});

describe("live log stream (PostgreSQL)", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  let pool;
  let server;
  let baseUrl;
  let stream;
  let idleStream;
  let login;
  let adminToken;
  let mobileToken;
  const opened = [];
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const memberId = randomUUID();
  const doorA = randomUUID();
  const doorB = randomUUID();
  const deviceA = randomUUID();
  const deviceB = randomUUID();
  const bleA = 3_000_000_000 + (Number.parseInt(tag, 16) % 100_000_000);
  const bleB = bleA + 1;
  let clockOffset = 0;

  const open = async (query = "", { token = adminToken, header = false } = {}) => {
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}/api/v1/access-logs/stream${query}`, {
      headers: header ? { authorization: `Bearer ${token}` } : {},
      signal: controller.signal,
    });
    opened.push(controller);
    return { response, controller };
  };
  const withToken = (extra = "") => `?access_token=${adminToken}${extra}`;
  // Streams of earlier tests count toward maxPerUser (3): close them before a test that opens new ones.
  const closeAll = async () => {
    opened.splice(0).forEach((c) => c.abort());
    for (const deadline = Date.now() + 2000; stream.clients.size > 0 && Date.now() < deadline;) {
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const insertEvent = (doorId, deviceId, seq, extra = {}) =>
    pool.query(
      `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, user_id, decision, reason_code,
         occurred_at_device, rssi_dbm, offline_review_required)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, now(), $7, $8) RETURNING event_id`,
      [doorId, deviceId, seq, memberId, extra.decision ?? "granted", extra.reason ?? "OK", extra.rssi ?? -60, extra.offline ?? false],
    ).then((r) => r.rows[0].event_id);

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url, application_name: `live-${tag}` });
    const hash = await hashPassword(PASSWORD);
    await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, display_name, system_role, password_hash) VALUES
       ($1, $3, $3, 'Live Admin', 'admin', $5), ($2, $4, $4, 'Live Member', 'member', $5)`,
      [adminId, memberId, `live-admin-${tag}@example.com`, `live-member-${tag}@example.com`, hash],
    );
    await pool.query("INSERT INTO doors (door_id, display_name, ble_id) VALUES ($1, $2, $3), ($4, $5, $6)",
      [doorA, `Live A ${tag}`, bleA, doorB, `Live B ${tag}`, bleB]);
    await pool.query(
      `INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version, key_id)
       VALUES ($1, $2, $3, 'active', 1, 'ce-door-key/v2'), ($4, $5, $6, 'active', 1, 'ce-door-key/v2')`,
      [deviceA, doorA, `LVA-${tag}`, deviceB, doorB, `LVB-${tag}`],
    );
    const { authService, handleAuthRoute } = createAuth({
      store: createPgAuthStore(pool), keys: createJwtKeys([generateTestKey("live")]),
    });
    const quiet = { error: () => {} };
    // Re-checks only before events (recheckMs is long), so the per-event check is what is tested here.
    stream = createLogStream({ pool, authService, heartbeatMs: 100, recheckMs: 60_000, maxPerUser: 3,
      listen: pgListener(pool, { retryMs: 200, log: quiet }), now: () => Date.now() + clockOffset });
    // Re-checks every 100 ms with no events: closes idle streams of a revoked admin.
    idleStream = createLogStream({ pool, authService, heartbeatMs: 60_000, recheckMs: 100,
      listen: pgListener(pool, { retryMs: 200, log: quiet }) });
    server = createServer(async (request, response) => {
      if (await handleAuthRoute(request, response)) return;
      if (request.url.includes("idle=1") && await idleStream.handleStreamRoute(request, response)) return;
      if (await stream.handleStreamRoute(request, response)) return;
      response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
    login = async (email, client) => (await (await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD, client }),
    })).json()).accessToken;
    adminToken = await login(`live-admin-${tag}@example.com`, "dashboard");
    mobileToken = await login(`live-admin-${tag}@example.com`, "mobile");
  });

  after(async () => {
    if (!pool) return;
    opened.forEach((c) => c.abort());
    await stream?.stop();
    await pool.query("DELETE FROM access_decisions WHERE user_id = ANY($1)", [[adminId, memberId]]);
    await idleStream?.stop();
    await pool.query("DELETE FROM access_events WHERE door_id = ANY($1)", [[doorA, doorB]]);
    await pool.query("DELETE FROM door_devices WHERE door_id = ANY($1)", [[doorA, doorB]]);
    await pool.query("DELETE FROM doors WHERE door_id = ANY($1)", [[doorA, doorB]]);
    await pool.query("DELETE FROM refresh_tokens WHERE user_id = ANY($1)", [[adminId, memberId]]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[adminId, memberId]]);
    server?.close();
    await pool.end();
  });

  test("needs a dashboard admin token (header or ?access_token=)", async () => {
    assert.equal((await open("", { token: null })).response.status, 401);
    assert.equal((await open("?access_token=garbage")).response.status, 401);
    assert.equal((await open("", { token: mobileToken, header: true })).response.status, 403);
    assert.equal((await open(withToken("&doorId=nope"))).response.status, 400);
    const ok = await open("", { header: true });
    assert.equal(ok.response.status, 200);
    assert.match(ok.response.headers.get("content-type"), /^text\/event-stream/);
    ok.controller.abort();
  });

  test("a stored door event is pushed as access-log in the AccessLog shape, with heartbeats", async () => {
    const { response, controller } = await open(withToken());
    const events = reader(response);
    await events.next((e) => e.comments.includes("connected"));
    const eventId = await insertEvent(doorA, deviceA, 1, { offline: true, rssi: -71 });
    // Matched by id: other test files write door events into the same database in parallel.
    const event = await events.next((e) => e.event === "access-log" && e.data.id === `evt-${eventId}`);
    assert.equal(event.data.decision, "GRANTED");
    assert.equal(event.data.userName, "Live Member");
    assert.deepEqual([event.data.rssi, event.data.offlineGrant, event.data.reviewStatus, event.data.riskScore],
      [-71, true, "pending", null]);
    await events.next((e) => e.comments.includes("ping"));
    controller.abort();
  });

  test("risk scores are pushed as risk-update with the latest score; doorId filters both", async () => {
    const all = reader((await open(withToken())).response);
    const onlyB = reader((await open(withToken(`&doorId=${doorB}`))).response);
    await all.next((e) => e.comments.includes("connected"));
    await onlyB.next((e) => e.comments.includes("connected"));
    const eventA = await insertEvent(doorA, deviceA, 2, { decision: "denied", reason: "TOO_FAR", rssi: -93 });
    await insertEvent(doorB, deviceB, 1);
    await pool.query(
      `INSERT INTO risk_scores (risk_score_id, event_id, log_id, model_version, score, label, top_factors, scored_at,
         scored_by_client) VALUES (gen_random_uuid(), $1, $2, 'iforest-3', 0.87, 'anomalous', '[]', now(), 'ce-risk')`,
      [eventA, `evt-${eventA}`],
    );
    assert.equal((await all.next((e) => e.event === "access-log" && e.data.id === `evt-${eventA}`)).data.reasonCode, "TOO_FAR");
    assert.deepEqual((await all.next((e) => e.event === "risk-update" && e.data.logId === `evt-${eventA}`)).data, { logId: `evt-${eventA}`, riskScore: 0.87 });
    const b = await onlyB.next((e) => e.event === "access-log");
    assert.equal(b.data.doorId, doorB);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(onlyB.events.filter((e) => e.event && e.event !== "ready").length, 0, "door A events and its risk update were filtered out");
  });

  test("a door credential decision is pushed as access-log with source issuance (migration 0011)", async () => {
    const onlyB = reader((await open(withToken(`&doorId=${doorB}`))).response);
    await onlyB.next((e) => e.comments.includes("connected"));
    const { rows } = await pool.query(
      `INSERT INTO access_decisions (decision_id, user_id, door_id, decision, reason_code, evaluated_at, client_rssi)
       VALUES (gen_random_uuid(), $1, $2, 'denied', 'OUTSIDE_SCHEDULE', now(), -64) RETURNING decision_seq`,
      [memberId, doorB],
    );
    const event = await onlyB.next((e) => e.event === "access-log");
    assert.equal(event.data.id, `dec-${rows[0].decision_seq}`);
    assert.deepEqual([event.data.source, event.data.decision, event.data.reasonCode, event.data.rssi, event.data.userName],
      ["issuance", "DENIED", "OUTSIDE_SCHEDULE", -64, "Live Member"]);
  });

  test("the stream ends when the access token expires, with session-ended TOKEN_EXPIRED", async () => {
    await closeAll();
    clockOffset = 15 * 60 * 1000; // the token is already past exp for the stream's clock
    try {
      const events = reader((await open(withToken())).response);
      assert.deepEqual((await events.next((e) => e.event === "session-ended")).data, { reason: "TOKEN_EXPIRED" });
      const deadline = Date.now() + 2000;
      while (!events.closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      assert.ok(events.closed);
    } finally {
      clockOffset = 0;
    }
  });

  test("an admin who is demoted or disabled stops receiving logs at once (review of #52)", async () => {
    await closeAll();
    // Filtered to this door: other test files write door events into the same database in parallel.
    const busy = reader((await open(withToken(`&doorId=${doorA}`))).response);
    const idle = reader((await open(withToken(`&doorId=${doorA}&idle=1`))).response);
    await busy.next((e) => e.event === "ready");
    await idle.next((e) => e.event === "ready");
    // What the admin routes do: demote (or disable) and bump token_version.
    await pool.query("UPDATE users SET system_role = 'member', token_version = token_version + 1 WHERE user_id = $1", [adminId]);
    try {
      const eventId = await insertEvent(doorA, deviceA, 50);
      assert.deepEqual((await busy.next((e) => e.event === "session-ended")).data, { reason: "ACCESS_REVOKED" });
      assert.equal(busy.events.filter((e) => e.event === "access-log" && e.data.id === `evt-${eventId}`).length, 0,
        "the new log was not sent");
      assert.deepEqual((await idle.next((e) => e.event === "session-ended")).data, { reason: "ACCESS_REVOKED" });
      const deadline = Date.now() + 2000;
      while (!(busy.closed && idle.closed) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      assert.ok(busy.closed && idle.closed);
      assert.equal((await open(withToken())).response.status, 401, "the old token cannot reopen it");
    } finally {
      await pool.query("UPDATE users SET system_role = 'admin', account_status = 'active' WHERE user_id = $1", [adminId]);
      adminToken = await login(`live-admin-${tag}@example.com`, "dashboard");
    }
    const disabled = reader((await open(withToken("&idle=1"))).response);
    await disabled.next((e) => e.event === "ready");
    await pool.query("UPDATE users SET account_status = 'disabled', token_version = token_version + 1 WHERE user_id = $1", [adminId]);
    try {
      assert.deepEqual((await disabled.next((e) => e.event === "session-ended")).data, { reason: "ACCESS_REVOKED" });
    } finally {
      await pool.query("UPDATE users SET account_status = 'active' WHERE user_id = $1", [adminId]);
      adminToken = await login(`live-admin-${tag}@example.com`, "dashboard");
    }
  });

  test("the real LISTEN connection dropping: resync, then streams work again after it reconnects", async () => {
    await closeAll();
    const events = reader((await open(withToken())).response);
    await events.next((e) => e.event === "ready");
    await pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE application_name = $1 AND query LIKE 'LISTEN %' AND pid <> pg_backend_pid()`,
      [`live-${tag}`],
    );
    assert.deepEqual((await events.next((e) => e.event === "resync")).data, { reason: "LISTENER_LOST" });
    let again;
    for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
      again = await open(withToken());
      if (again.response.status === 200) break;
      assert.equal(again.response.status, 503);
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(again.response.status, 200);
    const fresh = reader(again.response);
    await fresh.next((e) => e.event === "ready");
    const eventId = await insertEvent(doorA, deviceA, 60);
    assert.ok(await fresh.next((e) => e.event === "access-log" && e.data.id === `evt-${eventId}`));
    again.controller.abort();
  });

  test("too many open streams for one admin gives 429", async () => {
    opened.forEach((c) => c.abort());
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(stream.clients.size, 0, "closed connections are removed");
    for (let i = 0; i < 3; i++) assert.equal((await open(withToken())).response.status, 200);
    const fourth = await open(withToken());
    assert.equal(fourth.response.status, 429);
  });
});
