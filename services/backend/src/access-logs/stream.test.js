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
          else if (line.startsWith("id: ")) event.id = line.slice(4);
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
    const pool = { query: async (sql) => ({ rows: sql.includes("max(change_id)") ? [{ last: "7" }] : [] }) };
    const stream = createLogStream({ pool, authService, listen, heartbeatMs: 60_000 });
    const server = createServer(async (request, response) => {
      if (!(await stream.handleStreamRoute(request, response))) response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    const at = `http://localhost:${server.address().port}/api/v1/access-logs/stream?access_token=x`;
    try {
      const first = await fetch(at);
      assert.equal(first.status, 200);
      const events = reader(first);
      const ready = (await events.next((e) => e.event === "ready")).data;
      assert.ok(ready.connectedAt);
      assert.equal(ready.lastChangeId, "7");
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
  test("an event that cannot be loaded is not dropped silently: every stream gets resync (second review of #52)", async () => {
    const hooks = {};
    const listen = async (onPayload, { onReady }) => {
      Object.assign(hooks, { onPayload });
      onReady();
      return async () => {};
    };
    const user = { id: randomUUID() };
    const authService = { authenticate: async () => ({ user, claims: { client: "dashboard", role: "admin", exp: Math.floor(Date.now() / 1000) + 900 } }) };
    const pool = {
      query: async (sql) => {
        if (sql.includes("max(change_id)")) return { rows: [{ last: "7" }] };
        if (sql.startsWith("DELETE")) return { rows: [] };
        throw new Error("connection terminated"); // the row lookup fails
      },
    };
    const errors = [];
    const stream = createLogStream({ pool, authService, listen, heartbeatMs: 60_000, log: { error: (...a) => errors.push(a.join(" ")) } });
    const server = createServer(async (request, response) => {
      if (!(await stream.handleStreamRoute(request, response))) response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    const at = `http://localhost:${server.address().port}/api/v1/access-logs/stream?access_token=x`;
    try {
      const all = reader(await fetch(at));
      const doorOnly = reader(await fetch(`${at}&doorId=${randomUUID()}`));
      await all.next((e) => e.event === "ready");
      await doorOnly.next((e) => e.event === "ready");
      await hooks.onPayload(JSON.stringify({ change_id: "8", kind: "access-log", event_id: randomUUID() }));
      for (const events of [all, doorOnly]) {
        // The failed row's door is unknown, so a door-filtered stream may have missed it too.
        assert.deepEqual((await events.next((e) => e.event === "resync")).data, { reason: "EVENT_LOAD_FAILED" });
        const deadline = Date.now() + 2000;
        while (!events.closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
        assert.ok(events.closed);
      }
      assert.ok(errors.some((e) => e.includes("connection terminated")), "the failure is still logged");
      // A broken notification is treated the same way.
      const again = reader(await fetch(at));
      await again.next((e) => e.event === "ready");
      await hooks.onPayload("{not json");
      assert.deepEqual((await again.next((e) => e.event === "resync")).data, { reason: "EVENT_LOAD_FAILED" });
      // The cursor is checked before anything is sent.
      assert.equal((await fetch(`${at}&since=abc`)).status, 400);
      assert.equal((await fetch(at, { headers: { "last-event-id": "0" } })).status, 400);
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
  let flakyStream;
  let auths;
  let failLoads = false;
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
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, coalesce($9::timestamptz, now()), $7, $8) RETURNING event_id`,
      [doorId, deviceId, seq, memberId, extra.decision ?? "granted", extra.reason ?? "OK", extra.rssi ?? -60,
        extra.offline ?? false, extra.occurredAt ?? null],
    ).then((r) => r.rows[0].event_id);
  const insertScore = (eventId, score, model = "iforest-3") =>
    pool.query(
      `INSERT INTO risk_scores (risk_score_id, event_id, log_id, model_version, score, label, top_factors, scored_at,
         scored_by_client) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'anomalous', '[]', now(), 'ce-risk')`,
      [eventId, `evt-${eventId}`, model, score],
    );
  // A stream with its own options on its own server; open(query) returns its reader.
  const ownStream = async (options) => {
    const own = createLogStream({ pool, authService: auths, heartbeatMs: 60_000,
      listen: pgListener(pool, { retryMs: 200, log: { error: () => {} } }), ...options });
    const ownServer = createServer(async (request, response) => {
      if (!(await own.handleStreamRoute(request, response))) response.writeHead(404).end();
    });
    await new Promise((resolve) => ownServer.listen(0, resolve));
    return {
      open: async (query) => {
        const controller = new AbortController();
        opened.push(controller);
        return reader(await fetch(`http://localhost:${ownServer.address().port}/api/v1/access-logs/stream${query}`,
          { signal: controller.signal }));
      },
      stop: async () => {
        opened.forEach((c) => c.abort());
        await own.stop();
        ownServer.close();
      },
    };
  };
  const waitClosed = async (events) => {
    const deadline = Date.now() + 2000;
    while (!events.closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    return events.closed;
  };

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
    auths = authService;
    const quiet = { error: () => {} };
    // Re-checks only before events (recheckMs is long), so the per-event check is what is tested here.
    stream = createLogStream({ pool, authService, heartbeatMs: 100, recheckMs: 60_000, maxPerUser: 3, log: quiet,
      listen: pgListener(pool, { retryMs: 200, log: quiet }), now: () => Date.now() + clockOffset });
    // Re-checks every 100 ms with no events: closes idle streams of a revoked admin.
    idleStream = createLogStream({ pool, authService, heartbeatMs: 60_000, recheckMs: 100,
      listen: pgListener(pool, { retryMs: 200, log: quiet }) });
    // Row lookups fail while `failLoads` is set.
    const flakyPool = {
      query: (sql, params) => (failLoads && !sql.includes("live_log_changes")
        ? Promise.reject(new Error("lookup failed")) : pool.query(sql, params)),
      connect: () => pool.connect(),
    };
    flakyStream = createLogStream({ pool: flakyPool, authService, heartbeatMs: 60_000, recheckMs: 60_000,
      log: quiet, listen: pgListener(pool, { retryMs: 200, log: quiet }) });
    server = createServer(async (request, response) => {
      if (await handleAuthRoute(request, response)) return;
      if (request.url.includes("flaky=1") && await flakyStream.handleStreamRoute(request, response)) return;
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
    await flakyStream?.stop();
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
    // Decisions are in the change log too, so a reconnect with ?since= replays them (second review of #52).
    assert.match(event.id, /^[1-9][0-9]*$/);
    const before = String(BigInt(event.id) - 1n);
    const { rows: [prior] } = await pool.query("SELECT 1 FROM live_log_changes WHERE change_id = $1", [before]);
    if (prior) {
      await closeAll(); // at most 3 streams per admin
      const replayed = reader((await open(withToken(`&doorId=${doorB}&since=${before}`))).response);
      assert.equal((await replayed.next((e) => e.event === "access-log" && e.data.id === event.data.id)).id, event.id);
    }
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

  test("reconnecting with ?since= replays late door uploads and new scores for old logs (second review of #52)", async () => {
    const oldEvent = await insertEvent(doorA, deviceA, 70, { occurredAt: new Date(Date.now() - 3 * 3600_000) });
    const first = await open(withToken(`&doorId=${doorA}`));
    const live = reader(first.response);
    await live.next((e) => e.event === "ready");
    const seenId = await insertEvent(doorA, deviceA, 71);
    const seen = await live.next((e) => e.event === "access-log" && e.data.id === `evt-${seenId}`);
    assert.match(seen.id, /^[1-9][0-9]*$/, "every change carries its SSE id");
    first.controller.abort();

    // While the dashboard is away: a door uploads an offline log from two hours ago, a log from before the
    // last one seen gets a risk score, and a log on another door is stored.
    const late = await insertEvent(doorA, deviceA, 72, { occurredAt: new Date(Date.now() - 2 * 3600_000), offline: true });
    await insertScore(oldEvent, 0.91);
    const otherDoor = await insertEvent(doorB, deviceB, 70);
    // A reload "from the last log's occurred time" misses both: they are older than the last log seen.
    const { rows } = await pool.query("SELECT occurred_at_device < (SELECT occurred_at_device FROM access_events WHERE event_id = $2) AS older FROM access_events WHERE event_id = $1", [late, seenId]);
    assert.ok(rows[0].older);

    const back = reader((await open(withToken(`&doorId=${doorA}&since=${seen.id}`))).response);
    await back.next((e) => e.event === "ready");
    const lateLog = await back.next((e) => e.event === "access-log" && e.data.id === `evt-${late}`);
    assert.equal(lateLog.data.offlineGrant, true);
    const score = await back.next((e) => e.event === "risk-update" && e.data.logId === `evt-${oldEvent}`);
    assert.deepEqual(score.data, { logId: `evt-${oldEvent}`, riskScore: 0.91 });
    assert.ok(BigInt(score.id) > BigInt(lateLog.id), "replayed in the order the rows were written");
    assert.ok(BigInt(lateLog.id) > BigInt(seen.id));
    // Live events still follow the replay.
    const after = await insertEvent(doorA, deviceA, 73);
    await back.next((e) => e.event === "access-log" && e.data.id === `evt-${after}`);
    assert.equal(back.events.filter((e) => e.data?.id === `evt-${otherDoor}`).length, 0, "the door filter applies to the replay");
    // The same works with the Last-Event-ID header that EventSource sends when it reconnects by itself.
    const headerController = new AbortController();
    opened.push(headerController);
    const viaHeader = await fetch(`${baseUrl}/api/v1/access-logs/stream${withToken(`&doorId=${doorA}`)}`,
      { headers: { "last-event-id": seen.id }, signal: headerController.signal });
    await reader(viaHeader).next((e) => e.event === "access-log" && e.data.id === `evt-${late}`);
    opened.forEach((c) => c.abort());
  });

  test("a failed lookup ends the stream with resync, and ?since= then delivers the missed log (second review of #52)", async () => {
    await insertEvent(doorA, deviceA, 80); // so there is a change id to start from
    const events = reader((await open(withToken(`&doorId=${doorA}&flaky=1`))).response);
    const { lastChangeId } = (await events.next((e) => e.event === "ready")).data;
    assert.match(lastChangeId, /^[1-9][0-9]*$/);
    failLoads = true;
    let missed;
    try {
      missed = await insertEvent(doorA, deviceA, 81);
      assert.deepEqual((await events.next((e) => e.event === "resync")).data, { reason: "EVENT_LOAD_FAILED" });
      assert.ok(await waitClosed(events));
    } finally {
      failLoads = false;
    }
    assert.equal(events.events.filter((e) => e.event === "access-log").length, 0);
    const back = reader((await open(withToken(`&doorId=${doorA}&flaky=1&since=${lastChangeId}`))).response);
    assert.ok(await back.next((e) => e.event === "access-log" && e.data.id === `evt-${missed}`));
    opened.forEach((c) => c.abort());
  });

  test("a transaction that stays open gets its change id at commit, so ?since= cannot skip it (third review of #52)", async () => {
    const events = reader((await open(withToken(`&doorId=${doorA}`))).response);
    await events.next((e) => e.event === "ready");
    const slow = await pool.connect();
    let committed = false;
    try {
      await slow.query("BEGIN");
      // Written first, committed last (a long door upload or a slow risk job).
      const { rows: [slowRow] } = await slow.query(
        `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, user_id, decision, reason_code,
           occurred_at_device, rssi_dbm, offline_review_required)
         VALUES (gen_random_uuid(), $1, $2, 200, $3, 'granted', 'OK', now(), -60, false) RETURNING event_id`,
        [doorA, deviceA, memberId],
      );
      const quick = await insertEvent(doorA, deviceA, 201);
      const quickEvent = await events.next((e) => e.event === "access-log" && e.data.id === `evt-${quick}`);
      opened.forEach((c) => c.abort()); // the dashboard disconnects having seen `quick`
      await slow.query("COMMIT");
      committed = true;
      const { rows: [change] } = await pool.query(
        "SELECT change_id::text AS id FROM live_log_changes WHERE ref_id = $1 AND kind = 'access-log'", [slowRow.event_id]);
      assert.ok(BigInt(change.id) > BigInt(quickEvent.id), "the id follows commit order, not insert order");
      const back = reader((await open(withToken(`&doorId=${doorA}&since=${quickEvent.id}`))).response);
      const replayed = await back.next((e) => e.event === "access-log" && e.data.id === `evt-${slowRow.event_id}`);
      assert.equal(replayed.id, change.id);
    } finally {
      if (!committed) await slow.query("ROLLBACK").catch(() => {});
      slow.release();
      opened.forEach((c) => c.abort());
    }
  });

  test("replayed events pass the per-event token check, like live ones (third review of #52)", async () => {
    let allowed = Infinity;
    const revocable = { authenticate: async (token) => {
      if (allowed-- <= 0) throw new Error("token_version changed"); // what the real check does after a revoke
      return auths.authenticate(token);
    } };
    const own = await ownStream({ authService: revocable });
    try {
      const start = (await pool.query("SELECT max(change_id)::text AS id FROM live_log_changes")).rows[0].id;
      const ids = [];
      for (let i = 0; i < 3; i++) ids.push(await insertEvent(doorA, deviceA, 210 + i));
      allowed = 2; // opening the stream, then the first replayed log; access is revoked before the second
      const events = await own.open(withToken(`&doorId=${doorA}&since=${start}`));
      assert.deepEqual((await events.next((e) => e.event === "session-ended")).data, { reason: "ACCESS_REVOKED" });
      assert.ok(await waitClosed(events));
      const sent = events.events.filter((e) => e.event === "access-log").map((e) => e.data.id);
      assert.deepEqual(sent, [`evt-${ids[0]}`], "nothing after the revoke was sent");
    } finally {
      await own.stop();
    }
  });

  test("a cursor that cannot be replayed gets reload, and the stream goes on (second review of #52)", async () => {
    const gone = await insertEvent(doorA, deviceA, 90);
    const { rows: [change] } = await pool.query(
      "SELECT change_id::text AS id FROM live_log_changes WHERE ref_id = $1 AND kind = 'access-log'", [gone]);
    await pool.query("DELETE FROM live_log_changes WHERE change_id = $1", [change.id]); // as if pruned
    const expired = reader((await open(withToken(`&doorId=${doorA}&since=${change.id}`))).response);
    await expired.next((e) => e.event === "ready");
    assert.deepEqual((await expired.next((e) => e.event === "reload")).data, { reason: "CURSOR_EXPIRED" });
    const next = await insertEvent(doorA, deviceA, 91);
    await expired.next((e) => e.event === "access-log" && e.data.id === `evt-${next}`);

    opened.forEach((c) => c.abort());

    // More changes than the replay limit (20 on this stream): reload instead of a long replay.
    const small = await ownStream({ replayLimit: 20 });
    try {
      const start = (await pool.query("SELECT max(change_id)::text AS id FROM live_log_changes")).rows[0].id;
      for (let i = 0; i < 21; i++) await insertEvent(doorA, deviceA, 100 + i);
      const many = await small.open(withToken(`&doorId=${doorA}&since=${start}`));
      assert.deepEqual((await many.next((e) => e.event === "reload")).data, { reason: "TOO_MANY_CHANGES" });
      assert.equal(many.events.filter((e) => e.event === "access-log").length, 0);
    } finally {
      await small.stop();
    }

    // Changes older than the retention are deleted when a stream opens.
    // The newest change is never deleted (fourth review of #52), so the old row is followed by a new one.
    const { rows: [old] } = await pool.query(
      `INSERT INTO live_log_changes (kind, ref_id, changed_at) VALUES ('access-log', $1, now() - interval '25 hours')
       RETURNING change_id::text AS id`, [gone]);
    await insertEvent(doorA, deviceA, 92);
    const pruning = await ownStream({});
    try {
      await (await pruning.open(withToken())).next((e) => e.event === "ready");
      const { rows: left } = await pool.query("SELECT 1 FROM live_log_changes WHERE change_id = $1", [old.id]);
      assert.equal(left.length, 0, "a change older than 24 h is deleted");
    } finally {
      await pruning.stop();
    }
  });

  // Fourth review of #52. A pool whose row lookups wait `delays[n]` ms for the n-th lookup of a log row.
  const slowLookups = (delays) => {
    let n = 0;
    return {
      query: async (sql, params) => {
        if (/WHERE [el]\.event_id = \$1/.test(sql)) { // the row lookup in stream.js (alias l once #61 is in)
          const wait = delays[n++] ?? 0;
          if (wait) await new Promise((r) => setTimeout(r, wait));
        }
        return pool.query(sql, params);
      },
      connect: () => pool.connect(),
    };
  };
  const ascending = (ids) => ids.every((id, i) => i === 0 || BigInt(id) > BigInt(ids[i - 1]));

  test("a slow lookup of the first change does not let the next one overtake it (fourth review of #52)", async () => {
    const own = await ownStream({ pool: slowLookups([400, 0]) });
    try {
      const events = await own.open(withToken(`&doorId=${doorA}`));
      await events.next((e) => e.event === "ready");
      const first = await insertEvent(doorA, deviceA, 300);
      const second = await insertEvent(doorA, deviceA, 301);
      await events.next((e) => e.event === "access-log" && e.data.id === `evt-${second}`);
      const sent = events.events.concat().filter((e) => e.event === "access-log");
      // `next` removed the second one; the first must already have been there, before it.
      assert.deepEqual(sent.map((e) => e.data.id), [`evt-${first}`], "101 arrives before 102");
    } finally {
      await own.stop();
    }
  });

  test("events kept during a slow replay follow it in id order, each once (fourth review of #52)", async () => {
    // Lookup 1 = the replayed change (slow), 2 = first live change (slower), 3 = second live change.
    const own = await ownStream({ pool: slowLookups([300, 400, 0]) });
    try {
      const start = (await pool.query("SELECT max(change_id)::text AS id FROM live_log_changes")).rows[0].id;
      const missed = await insertEvent(doorA, deviceA, 310);
      const events = await own.open(withToken(`&doorId=${doorA}&since=${start}`));
      await events.next((e) => e.event === "ready");
      const liveA = await insertEvent(doorA, deviceA, 311);
      const liveB = await insertEvent(doorA, deviceA, 312);
      const last = await events.next((e) => e.event === "access-log" && e.data.id === `evt-${liveB}`, 5000);
      const sent = [...events.events.filter((e) => e.event === "access-log"), last];
      assert.deepEqual(sent.map((e) => e.data.id), [`evt-${missed}`, `evt-${liveA}`, `evt-${liveB}`]);
      assert.ok(ascending(sent.map((e) => e.id)), "SSE ids only go up");
    } finally {
      await own.stop();
    }
  });

  test("a valid cursor with nothing newer replays nothing and does not ask for a reload (fourth review of #52)", async () => {
    await insertEvent(doorA, deviceA, 320);
    const latest = (await pool.query("SELECT max(change_id)::text AS id FROM live_log_changes")).rows[0].id;
    const events = reader((await open(withToken(`&doorId=${doorA}&since=${latest}`))).response);
    assert.equal((await events.next((e) => e.event === "ready")).data.lastChangeId, latest);
    const next = await insertEvent(doorA, deviceA, 321);
    const live = await events.next((e) => e.event === "access-log" && e.data.id === `evt-${next}`);
    assert.ok(BigInt(live.id) > BigInt(latest));
    assert.equal(events.events.filter((e) => e.event === "reload").length, 0, "up to date is not CURSOR_EXPIRED");
    opened.forEach((c) => c.abort());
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
