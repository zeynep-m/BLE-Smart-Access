// SW-T35 door endpoints. The CE security service is replaced by a stand-in that follows
// contracts/api/ce-security-internal.md and ce_security/sync/log_batch.py (same MAC labels, same row format).
// CE client tests run always; route tests need PostgreSQL with migrations 0001, 0003-0006:
//   $env:TEST_DATABASE_URL="postgres://postgres:postgres@localhost:5432/ble_access"; npm test
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { CeError, createCeClient } from "../ce/client.js";
import { createDeviceRoutes } from "./device-routes.js";

const url = process.env.TEST_DATABASE_URL;
const DOOR_KEY = Buffer.alloc(32, 0x5a);
const mac = (label, body) => createHmac("sha256", DOOR_KEY).update(`${label}\n${body}`).digest("hex");

// Stand-in for the CE service (one door key for every door).
function fakeCe() {
  const calls = [];
  return {
    calls,
    async verifyLogBatch({ doorId, deviceId, body, tag, receivedAt }) {
      calls.push("verify");
      if (mac("ce-logbatch/v2", body) !== tag) throw new CeError(401, { ok: false, error: "BAD_TAG" });
      const batch = JSON.parse(body);
      if (batch.door_id !== doorId) throw new CeError(400, { ok: false, error: "BAD_BODY" });
      const received = new Date(receivedAt);
      const events = batch.records.map((r) => {
        const sameBoot = r.boot_id === batch.boot_id;
        return {
          event_id: randomUUIDFor(deviceId, r.seq),
          door_id: doorId,
          device_id: deviceId,
          device_sequence: r.seq,
          user_id: r.user_id,
          credential_ref: r.credential_id,
          decision: r.event,
          reason_code: r.reason,
          occurred_at_device: (sameBoot ? new Date(received - (batch.uptime_ms - r.uptime_ms)) : received).toISOString(),
          time_source: sameBoot ? "device_uptime" : "server_receipt",
          rssi_dbm: r.rssi,
          offline_review_required: Boolean(r.offline),
          device_boot_id: r.boot_id,
        };
      });
      return { ok: true, ack_up_to: Math.max(0, ...batch.records.map((r) => r.seq)), events };
    },
    async signRevocationList({ doorId, version, userIds, nonce }) {
      calls.push("sign");
      const body = JSON.stringify({ type: "revocation-list", door_id: doorId, version, nonce, user_ids: userIds });
      return { door_id: doorId, version, body, tag: mac("ce-revlist/v2", body) };
    },
  };
}

// Deterministic per (device, seq), like CE's uuid5: retries produce the same event_id.
const ids = new Map();
function randomUUIDFor(deviceId, seq) {
  const key = `${deviceId}:${seq}`;
  if (!ids.has(key)) ids.set(key, randomUUID());
  return ids.get(key);
}

describe("CE client", () => {
  let server;
  let baseUrl;
  let seen;

  before(async () => {
    server = createServer(async (request, response) => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      seen = { path: request.url, token: request.headers["x-internal-token"], body: JSON.parse(raw) };
      const status = seen.body.tag === "bad" ? 401 : 200;
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(status === 200 ? { ok: true, ack_up_to: 3, events: [] } : { ok: false, error: "BAD_TAG" }));
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
  });

  after(() => server.close());

  test("sends the internal token and the contract field names", async () => {
    const ce = createCeClient({ baseUrl, token: "secret" });
    const result = await ce.verifyLogBatch({ doorId: "d", deviceId: "v", body: "{}", tag: "t", receivedAt: "now" });
    assert.equal(result.ack_up_to, 3);
    assert.equal(seen.path, "/internal/v1/log-batches/verify");
    assert.equal(seen.token, "secret");
    assert.deepEqual(seen.body, { door_id: "d", device_id: "v", body: "{}", tag: "t", received_at: "now" });
    await ce.signRevocationList({ doorId: "d", version: 2, userIds: [], nonce: "n" });
    assert.equal(seen.path, "/internal/v1/revocation-lists/sign");
    assert.deepEqual(seen.body, { door_id: "d", version: 2, user_ids: [], nonce: "n" });
  });

  test("CE errors keep their status; missing config or a dead service gives 503", async () => {
    const ce = createCeClient({ baseUrl, token: "secret" });
    await assert.rejects(ce.verifyLogBatch({ tag: "bad" }), (e) => e instanceof CeError && e.status === 401);
    await assert.rejects(createCeClient({ baseUrl: undefined, token: undefined }).verifyLogBatch({}), { status: 503 });
    await assert.rejects(createCeClient({ baseUrl: "http://127.0.0.1:9", token: "x" }).verifyLogBatch({}), { status: 503 });
  });
});

describe("door sync endpoints (PostgreSQL)", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  let pool;
  let server;
  let baseUrl;
  let bleId;
  const ce = fakeCe();
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const doorId = randomUUID();
  const deviceId = randomUUID();
  const credentialId = randomUUID();

  const batch = (records, { bootId = 1, uptime = 100_000 } = {}) =>
    JSON.stringify({ type: "log-batch", door_id: doorId, boot_id: bootId, uptime_ms: uptime, records });
  const record = (seq, extra = {}) => ({
    seq, boot_id: 1, uptime_ms: 90_000 + seq, event: "granted", reason: "OK", user_id: userA,
    credential_id: null, rssi: -58, offline: false, ...extra,
  });
  const upload = (body, { tagHeader = mac("ce-logbatch/v2", body), door = doorId } = {}) =>
    fetch(`${baseUrl}/api/v1/doors/${door}/logs`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(tagHeader ? { "x-ce-tag": tagHeader } : {}) },
      body,
    });
  const nonce = () => randomBytes(16).toString("hex");

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
    await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, system_role) VALUES
       ($1, $4, $4, 'admin'), ($2, $5, $5, 'member'), ($3, $6, $6, 'member')`,
      [adminId, userA, userB, `sync-admin-${tag}@example.com`, `sync-a-${tag}@example.com`, `sync-b-${tag}@example.com`],
    );
    const { rows } = await pool.query(
      "INSERT INTO doors (door_id, display_name) VALUES ($1, $2) RETURNING (to_jsonb(doors) ->> 'ble_id') AS ble_id",
      [doorId, `Sync door ${tag}`],
    );
    bleId = rows[0].ble_id;
    await pool.query(
      `INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version)
       VALUES ($1, $2, $3, 'active', 4)`,
      [deviceId, doorId, `SYNC-${tag}`],
    );
    await pool.query(
      `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id)
       VALUES ($1, $3, $5, 'member', now() - interval '1 day', $6), ($2, $4, $5, 'member', now() - interval '1 day', $6)`,
      [randomUUID(), randomUUID(), userA, userB, doorId, adminId],
    );
    await pool.query(
      `INSERT INTO credential_issuances (credential_id, user_id, door_id, device_id, challenge_digest, issued_at,
         expires_at, policy_version, key_id)
       VALUES ($1, $2, $3, $4, '\\x00', now(), now() + interval '60 seconds', 4, 'ce-door-key/v2')`,
      [credentialId, userA, doorId, deviceId],
    );
    const handle = createDeviceRoutes({ pool, ce });
    server = createServer(async (request, response) => {
      if (await handle(request, response)) return;
      response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
  });

  after(async () => {
    await pool.query("DELETE FROM access_events WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM credential_issuances WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM access_grants WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM door_devices WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM doors WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[adminId, userA, userB]]);
    server.close();
    await pool.end();
  });

  describe("POST /doors/{id}/logs", () => {
    test("stores a signed batch, acks it and marks the used credential consumed", async () => {
      const res = await upload(batch([
        record(1, { credential_id: credentialId }),
        record(2, { event: "denied", reason: "TOO_FAR", rssi: -88 }),
        record(3, { offline: true }),
      ]));
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ack_up_to: 3, accepted: 3, duplicates: 0 });

      const { rows } = await pool.query(
        `SELECT device_sequence::int AS seq, decision, reason_code, rssi_dbm, offline_review_required, time_source
         FROM access_events WHERE door_id = $1 ORDER BY device_sequence`,
        [doorId],
      );
      assert.deepEqual(rows.map((r) => [r.seq, r.decision, r.reason_code, r.rssi_dbm, r.offline_review_required]), [
        [1, "granted", "OK", -58, false], [2, "denied", "TOO_FAR", -88, false], [3, "granted", "OK", -58, true],
      ]);
      assert.ok(rows.every((r) => r.time_source === "device_uptime"));
      const credential = await pool.query("SELECT credential_status FROM credential_issuances WHERE credential_id = $1", [credentialId]);
      assert.equal(credential.rows[0].credential_status, "consumed");
      const device = await pool.query("SELECT last_sync_at, last_event_sequence::int AS seq FROM door_devices WHERE device_id = $1", [deviceId]);
      assert.equal(device.rows[0].seq, 3);
      assert.ok(device.rows[0].last_sync_at);
    });

    test("a resent batch (lost ack) is counted as duplicates, never stored twice", async () => {
      const res = await upload(batch([record(2), record(3), record(4, { boot_id: 0 })]));
      assert.deepEqual(await res.json(), { ack_up_to: 4, accepted: 1, duplicates: 2 });
      const { rows } = await pool.query(
        "SELECT count(*)::int AS n, max(time_source) FILTER (WHERE device_sequence = 4) AS ts FROM access_events WHERE door_id = $1",
        [doorId],
      );
      assert.equal(rows[0].n, 4);
      assert.equal(rows[0].ts, "server_receipt", "record from an earlier boot cannot be placed in time");
    });

    test("bad or missing tag gives 401 and stores nothing", async () => {
      const body = batch([record(10)]);
      assert.equal((await upload(body, { tagHeader: "0".repeat(64) })).status, 401);
      assert.equal((await upload(body, { tagHeader: null })).status, 401);
      const { rows } = await pool.query("SELECT 1 FROM access_events WHERE door_id = $1 AND device_sequence = 10", [doorId]);
      assert.equal(rows.length, 0);
    });

    test("the numeric ble id works as the door id; unknown doors give 404", async () => {
      const res = await upload(batch([record(5)]), { door: bleId });
      assert.equal(res.status, 200);
      assert.equal((await upload(batch([record(6)]), { door: randomUUID() })).status, 404);
      assert.equal((await upload(batch([record(6)]), { door: "abc" })).status, 404);
    });
  });

  describe("GET /doors/{id}/revocations", () => {
    test("needs a 32 hex nonce", async () => {
      for (const bad of ["", "?nonce=xyz", `?nonce=${"A".repeat(32)}`]) {
        assert.equal((await fetch(`${baseUrl}/api/v1/doors/${doorId}/revocations${bad}`)).status, 400, bad);
      }
    });

    test("returns the CE-signed body unchanged, with the door's nonce and policy version", async () => {
      const n = nonce();
      const res = await fetch(`${baseUrl}/api/v1/doors/${doorId}/revocations?nonce=${n}`);
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.equal(res.headers.get("x-ce-tag"), mac("ce-revlist/v2", body));
      assert.deepEqual(JSON.parse(body), { type: "revocation-list", door_id: doorId, version: 4, nonce: n, user_ids: [] });
    });

    test("lists users disabled or whose grant here was revoked in the last 24 hours", async () => {
      await pool.query("UPDATE access_grants SET grant_status = 'revoked', revoked_at = now() WHERE user_id = $1", [userA]);
      await pool.query("UPDATE users SET account_status = 'disabled', updated_at = now() WHERE user_id = $1", [userB]);
      let list = JSON.parse(await (await fetch(`${baseUrl}/api/v1/doors/${doorId}/revocations?nonce=${nonce()}`)).text());
      assert.deepEqual(list.user_ids, [userA, userB].sort());

      // Older changes add nothing: a credential lives 60 s and a door is offline after 10 minutes.
      await pool.query("UPDATE access_grants SET revoked_at = now() - interval '2 days' WHERE user_id = $1", [userA]);
      await pool.query("UPDATE users SET updated_at = now() - interval '2 days' WHERE user_id = $1", [userB]);
      list = JSON.parse(await (await fetch(`${baseUrl}/api/v1/doors/${doorId}/revocations?nonce=${nonce()}`)).text());
      assert.deepEqual(list.user_ids, []);
    });

    test("a revoked device gets no answer (404)", async () => {
      await pool.query("UPDATE door_devices SET device_status = 'revoked' WHERE device_id = $1", [deviceId]);
      assert.equal((await fetch(`${baseUrl}/api/v1/doors/${doorId}/revocations?nonce=${nonce()}`)).status, 404);
      assert.equal((await upload(batch([record(7)]))).status, 404);
    });
  });
});

describe("revocation rate limit", () => {
  test("30 requests per minute per door, then 429 with Retry-After; other doors are not affected", async () => {
    const { createDoorRateLimiter } = await import("./device-routes.js");
    let now = 0;
    const check = createDoorRateLimiter({ max: 30, windowMs: 60_000 }, () => now);
    for (let i = 0; i < 30; i += 1) check("door-a");
    assert.throws(() => check("door-a"), (e) => e.status === 429 && e.headers["retry-after"] === "60");
    check("door-b");
    now = 60_001;
    check("door-a");
  });
});
