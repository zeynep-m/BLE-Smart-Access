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
import { createLogStream } from "./stream.js";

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

describe("live log stream (PostgreSQL)", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  let pool;
  let server;
  let baseUrl;
  let stream;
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
  const insertEvent = (doorId, deviceId, seq, extra = {}) =>
    pool.query(
      `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, user_id, decision, reason_code,
         occurred_at_device, rssi_dbm, offline_review_required)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, now(), $7, $8) RETURNING event_id`,
      [doorId, deviceId, seq, memberId, extra.decision ?? "granted", extra.reason ?? "OK", extra.rssi ?? -60, extra.offline ?? false],
    ).then((r) => r.rows[0].event_id);

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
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
    stream = createLogStream({ pool, authService, heartbeatMs: 100, maxPerUser: 3, now: () => Date.now() + clockOffset });
    server = createServer(async (request, response) => {
      if (await handleAuthRoute(request, response)) return;
      if (await stream.handleStreamRoute(request, response)) return;
      response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
    const login = async (email, client) => (await (await fetch(`${baseUrl}/api/v1/auth/login`, {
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
    // Other test files run in parallel and write logs too, so wait for this door's event.
    const event = await events.next((e) => e.event === "access-log" && e.data.doorId === doorA);
    assert.equal(event.data.id, `evt-${eventId}`);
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
    assert.equal((await all.next((e) => e.event === "access-log" && e.data.doorId === doorA && e.data.seq === 2)).data.reasonCode, "TOO_FAR");
    assert.deepEqual((await all.next((e) => e.event === "risk-update" && e.data.logId === `evt-${eventA}`)).data, { logId: `evt-${eventA}`, riskScore: 0.87 });
    const b = await onlyB.next((e) => e.event === "access-log");
    assert.equal(b.data.doorId, doorB);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(onlyB.events.filter((e) => e.event).length, 0, "door A events and its risk update were filtered out");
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

  test("the stream ends when the access token expires", async () => {
    clockOffset = 15 * 60 * 1000; // the token is already past exp for the stream's clock
    try {
      const events = reader((await open(withToken())).response);
      const deadline = Date.now() + 2000;
      while (!events.closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      assert.ok(events.closed);
    } finally {
      clockOffset = 0;
    }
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
