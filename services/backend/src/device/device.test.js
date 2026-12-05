// SW-T35 door endpoints. The CE security service is replaced by a stand-in that follows
// contracts/api/ce-security-internal.md and ce_security/sync/log_batch.py (same MAC labels, same row format).
// CE client tests run always; route tests need PostgreSQL with migrations 0001, 0003-0006:
//   $env:TEST_DATABASE_URL="postgres://postgres:postgres@localhost:5432/ble_access"; npm test
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { CeError, createCeClient } from "../ce/client.js";
import { createDeviceRoutes } from "./device-routes.js";

const url = process.env.TEST_DATABASE_URL;
const DOOR_KEY = Buffer.alloc(32, 0x5a);
const mac = (label, body) => createHmac("sha256", DOOR_KEY).update(`${label}\n${body}`).digest("hex");

// Stand-in for the CE service (one door key for every door), CE-T7 credential v1: doors and users by bleId.
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const ackTag = (bleId, ackUpTo, body) => mac("ce-logack/v1", `${bleId}\n${ackUpTo}\n${sha256(body)}`);
const hexToUuid = (h) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
function fakeCe() {
  const calls = [];
  return {
    calls,
    async verifyLogBatch({ doorBleId, deviceId, body, tag, receivedAt }) {
      calls.push("verify");
      if (mac("ce-logbatch/v1", body) !== tag) throw new CeError(401, { ok: false, error: "BAD_TAG" });
      const batch = JSON.parse(body);
      if (batch.doorId !== doorBleId) throw new CeError(400, { ok: false, error: "BAD_BODY" });
      const received = new Date(receivedAt);
      const events = batch.records.map((r) => {
        const sameBoot = r.bootId === batch.bootId;
        return {
          event_id: randomUUIDFor(deviceId, r.seq),
          device_id: deviceId,
          door_ble_id: doorBleId,
          device_sequence: r.seq,
          user_ble_id: r.userId,
          credential_ref: r.credentialId ? hexToUuid(r.credentialId) : null,
          decision: r.event.toLowerCase(),
          reason_code: r.reason,
          occurred_at_device: (sameBoot ? new Date(received - (batch.uptimeMs - r.uptimeMs)) : received).toISOString(),
          time_source: sameBoot ? "device_uptime" : "server_receipt",
          rssi_dbm: r.rssi,
          offline_review_required: Boolean(r.offline) && r.event === "GRANTED",
          device_boot_id: r.bootId,
        };
      });
      const ackUpTo = Math.max(0, ...batch.records.map((r) => r.seq));
      return { ok: true, ack_up_to: ackUpTo, ack_tag: ackTag(doorBleId, ackUpTo, body), events };
    },
    async signRevocationList({ doorBleId, version, userBleIds, nonce, config, requestTag }) {
      calls.push("sign");
      if (requestTag !== mac("ce-revreq/v1", `${doorBleId}\n${nonce}`)) {
        throw new CeError(401, { ok: false, error: "BAD_REQUEST_TAG" });
      }
      const message = { type: "revocation-list", doorId: doorBleId, version, userIds: userBleIds, nonce };
      if (config) message.config = config;
      const body = JSON.stringify(message);
      return { door_ble_id: doorBleId, version, body, tag: mac("ce-revlist/v1", body) };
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
      response.end(JSON.stringify(status === 200 ? { ok: true, ack_up_to: 3, ack_tag: "a".repeat(64), events: [] } : { ok: false, error: "BAD_TAG" }));
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
  });

  after(() => server.close());

  test("sends the internal token and the contract field names", async () => {
    const ce = createCeClient({ baseUrl, token: "secret" });
    const result = await ce.verifyLogBatch({ doorBleId: 7, deviceId: "v", body: "{}", tag: "t", receivedAt: "now" });
    assert.equal(result.ack_up_to, 3);
    assert.equal(seen.path, "/internal/v1/log-batches/verify");
    assert.equal(seen.token, "secret");
    assert.deepEqual(seen.body, { door_ble_id: 7, device_id: "v", body: "{}", tag: "t", received_at: "now" });
    await ce.signRevocationList({ doorBleId: 7, version: 2, userBleIds: [3], nonce: "n", requestTag: "r" });
    assert.equal(seen.path, "/internal/v1/revocation-lists/sign");
    assert.deepEqual(seen.body, { door_ble_id: 7, version: 2, user_ble_ids: [3], nonce: "n", request_tag: "r" });
    await ce.signRevocationList({
      doorBleId: 7, version: 2, userBleIds: [], nonce: "n", requestTag: "r", config: { offlineMode: "disabled" },
    });
    assert.deepEqual(seen.body.config, { offlineMode: "disabled" });
    await ce.doorKey({ doorBleId: 7 });
    assert.equal(seen.path, "/internal/v1/doors/key");
    assert.deepEqual(seen.body, { door_ble_id: 7 });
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
  const userBle = {};
  const ce = fakeCe();
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const doorId = randomUUID();
  const deviceId = randomUUID();
  const credentialId = randomUUID();
  const credentialHex = credentialId.replaceAll("-", ""); // what the door logs (credential v1 nonce)

  const batch = (records, { bootId = 1, uptime = 100_000 } = {}) =>
    JSON.stringify({ type: "log-batch", doorId: bleId, bootId, uptimeMs: uptime, records });
  const record = (seq, extra = {}) => ({
    seq, bootId: 1, uptimeMs: 90_000 + seq, event: "GRANTED", reason: "OK", userId: userBle.a,
    credentialId: null, rssi: -58, offline: false, ...extra,
  });
  const upload = (body, { tagHeader = mac("ce-logbatch/v1", body), door = bleId } = {}) =>
    fetch(`${baseUrl}/api/v1/doors/${door}/logs`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(tagHeader ? { "x-ce-tag": tagHeader } : {}) },
      body,
    });
  const nonce = () => randomBytes(16).toString("hex");
  // The door signs its fetch: X-CE-Tag = HMAC(door_key, "ce-revreq/v1\n<bleId>\n<nonce>").
  const fetchList = (n = nonce(), { door = bleId, tagHeader = mac("ce-revreq/v1", `${bleId}\n${n}`) } = {}) =>
    fetch(`${baseUrl}/api/v1/doors/${door}/revocations?nonce=${n}`, { headers: tagHeader ? { "x-ce-tag": tagHeader } : {} });

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
    const users = await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, system_role) VALUES
       ($1, $4, $4, 'admin'), ($2, $5, $5, 'member'), ($3, $6, $6, 'member') RETURNING user_id, ble_id`,
      [adminId, userA, userB, `sync-admin-${tag}@example.com`, `sync-a-${tag}@example.com`, `sync-b-${tag}@example.com`],
    );
    for (const row of users.rows) {
      if (row.user_id === userA) userBle.a = Number(row.ble_id);
      if (row.user_id === userB) userBle.b = Number(row.ble_id);
    }
    const { rows } = await pool.query(
      `INSERT INTO doors (door_id, display_name, offline_mode, rssi_threshold) VALUES ($1, $2, 'disabled', -75)
       RETURNING ble_id`,
      [doorId, `Sync door ${tag}`],
    );
    bleId = Number(rows[0].ble_id);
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
       VALUES ($1, $2, $3, $4, '\\x00', now(), now() + interval '60 seconds', 4, 'ce-door-key/v1')`,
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

  describe("POST /doors/{bleDoorId}/logs", () => {
    test("stores a signed batch, maps user bleIds, marks the used credential consumed and signs the ack", async () => {
      const body = batch([
        record(1, { credentialId: credentialHex }),
        record(2, { event: "DENIED", reason: "TOO_FAR", rssi: -88, userId: userBle.b }),
        record(3, { offline: true }),
        record(4, { event: "DENIED", reason: "BAD_SIGNATURE", userId: null }),
      ]);
      const res = await upload(body);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { accepted: 4, duplicates: 0, ackUpTo: 4 });
      // The door deletes its records only if this tag verifies for the batch it sent (OQ-13).
      assert.equal(res.headers.get("x-ce-tag"), ackTag(bleId, 4, body));

      const { rows } = await pool.query(
        `SELECT device_sequence::int AS seq, user_id, decision, reason_code, rssi_dbm, offline_review_required, time_source
         FROM access_events WHERE door_id = $1 ORDER BY device_sequence`,
        [doorId],
      );
      assert.deepEqual(rows.map((r) => [r.seq, r.user_id, r.decision, r.reason_code, r.rssi_dbm, r.offline_review_required]), [
        [1, userA, "granted", "OK", -58, false], [2, userB, "denied", "TOO_FAR", -88, false],
        [3, userA, "granted", "OK", -58, true], [4, null, "denied", "BAD_SIGNATURE", -58, false],
      ]);
      assert.ok(rows.every((r) => r.time_source === "device_uptime"));
      const credential = await pool.query("SELECT credential_status FROM credential_issuances WHERE credential_id = $1", [credentialId]);
      assert.equal(credential.rows[0].credential_status, "consumed");
      const device = await pool.query("SELECT last_sync_at, last_event_sequence::int AS seq FROM door_devices WHERE device_id = $1", [deviceId]);
      assert.equal(device.rows[0].seq, 4);
      assert.ok(device.rows[0].last_sync_at);
    });

    test("a resent batch (lost ack) is counted as duplicates, never stored twice", async () => {
      const res = await upload(batch([record(2), record(3), record(5, { bootId: 0 })]));
      assert.deepEqual(await res.json(), { accepted: 1, duplicates: 2, ackUpTo: 5 });
      const { rows } = await pool.query(
        "SELECT count(*)::int AS n, max(time_source) FILTER (WHERE device_sequence = 5) AS ts FROM access_events WHERE door_id = $1",
        [doorId],
      );
      assert.equal(rows[0].n, 5);
      assert.equal(rows[0].ts, "server_receipt", "record from an earlier boot cannot be placed in time");
    });

    test("an unknown user bleId is stored without a user", async () => {
      const res = await upload(batch([record(6, { userId: 4_000_000_000 })]));
      assert.equal(res.status, 200);
      const { rows } = await pool.query("SELECT user_id FROM access_events WHERE door_id = $1 AND device_sequence = 6", [doorId]);
      assert.equal(rows[0].user_id, null);
    });

    test("bad or missing tag gives 401 and stores nothing", async () => {
      const body = batch([record(10)]);
      assert.equal((await upload(body, { tagHeader: "0".repeat(64) })).status, 401);
      assert.equal((await upload(body, { tagHeader: null })).status, 401);
      const { rows } = await pool.query("SELECT 1 FROM access_events WHERE door_id = $1 AND device_sequence = 10", [doorId]);
      assert.equal(rows.length, 0);
    });

    test("a CE reply without a valid ack tag stores nothing (503)", async () => {
      const broken = { ...ce, verifyLogBatch: async (args) => ({ ...(await ce.verifyLogBatch(args)), ack_tag: undefined }) };
      const handle = createDeviceRoutes({ pool, ce: broken });
      const other = createServer(async (request, response) => {
        if (!(await handle(request, response))) response.writeHead(404).end();
      });
      await new Promise((resolve) => other.listen(0, resolve));
      const body = batch([record(11)]);
      const res = await fetch(`http://localhost:${other.address().port}/api/v1/doors/${bleId}/logs`, {
        method: "POST", headers: { "x-ce-tag": mac("ce-logbatch/v1", body) }, body,
      });
      other.close();
      assert.equal(res.status, 503);
      const { rows } = await pool.query("SELECT 1 FROM access_events WHERE door_id = $1 AND device_sequence = 11", [doorId]);
      assert.equal(rows.length, 0);
    });

    test("the door UUID works as well; unknown doors give 404", async () => {
      const res = await upload(batch([record(7)]), { door: doorId });
      assert.equal(res.status, 200);
      assert.equal((await upload(batch([record(8)]), { door: randomUUID() })).status, 404);
      assert.equal((await upload(batch([record(8)]), { door: "abc" })).status, 404);
    });
  });

  describe("GET /doors/{bleDoorId}/revocations", () => {
    test("needs a 32 hex nonce", async () => {
      for (const bad of ["", "?nonce=xyz", `?nonce=${"A".repeat(32)}`]) {
        assert.equal((await fetch(`${baseUrl}/api/v1/doors/${bleId}/revocations${bad}`)).status, 400, bad);
      }
    });

    test("needs the door's request tag (ce-revreq/v1); a wrong or missing one gets 401 and nothing is signed", async () => {
      const before = ce.calls.filter((c) => c === "sign").length;
      assert.equal((await fetchList(nonce(), { tagHeader: null })).status, 401);
      assert.equal((await fetchList(nonce(), { tagHeader: "0".repeat(64) })).status, 401);
      const n = nonce();
      // A tag for another nonce cannot be replayed.
      assert.equal((await fetchList(n, { tagHeader: mac("ce-revreq/v1", `${bleId}\n${nonce()}`) })).status, 401);
      assert.equal(ce.calls.filter((c) => c === "sign").length, before + 2, "missing tag never reaches CE");
    });

    test("returns the CE-signed body unchanged, with nonce, policy version and the door settings", async () => {
      const n = nonce();
      const res = await fetchList(n);
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.equal(res.headers.get("x-ce-tag"), mac("ce-revlist/v1", body));
      assert.deepEqual(JSON.parse(body), {
        type: "revocation-list", doorId: bleId, version: 4, userIds: [], nonce: n,
        config: { offlineMode: "disabled", rssiThreshold: -75 },
      });
    });

    test("lists the bleIds of users disabled or whose grant here was revoked in the last 10 minutes", async () => {
      await pool.query("UPDATE access_grants SET grant_status = 'revoked', revoked_at = now() WHERE user_id = $1", [userA]);
      await pool.query("UPDATE users SET account_status = 'disabled', updated_at = now() WHERE user_id = $1", [userB]);
      let list = JSON.parse(await (await fetchList()).text());
      assert.deepEqual(list.userIds, [userBle.a, userBle.b].sort((x, y) => x - y));

      // Older changes add nothing: a credential lives 60 s and a door is offline after 10 minutes (review of #38).
      await pool.query("UPDATE access_grants SET revoked_at = now() - interval '11 minutes' WHERE user_id = $1", [userA]);
      await pool.query("UPDATE users SET updated_at = now() - interval '11 minutes' WHERE user_id = $1", [userB]);
      list = JSON.parse(await (await fetchList()).text());
      assert.deepEqual(list.userIds, []);

      await pool.query("UPDATE access_grants SET revoked_at = now() - interval '9 minutes' WHERE user_id = $1", [userA]);
      list = JSON.parse(await (await fetchList()).text());
      assert.deepEqual(list.userIds, [userBle.a]);
    });

    // Review of PR #38: a user who got access back must not stay blocked by the door, but only once no
    // credential from before the revoke can work any more (90 s; second review of #38).
    test("a re-granted active user is left out after 90 s; a disabled user or a grant that is not valid yet is not", async () => {
      await pool.query("UPDATE access_grants SET revoked_at = now() - interval '2 minutes' WHERE user_id = $1", [userA]);
      await pool.query("UPDATE users SET updated_at = now() - interval '2 minutes' WHERE user_id = $1", [userB]);
      const regrantA = randomUUID();
      const regrantB = randomUUID();
      try {
        // New grants for both; B's account is still disabled.
        await pool.query(
          `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id) VALUES
           ($1, $3, $5, 'member', now(), $6), ($2, $4, $5, 'member', now(), $6)`,
          [regrantA, regrantB, userA, userB, doorId, adminId],
        );
        let list = JSON.parse(await (await fetchList()).text());
        assert.deepEqual(list.userIds, [userBle.b], "A has access again; B is disabled");

        // A grant that starts later does not restore access yet.
        await pool.query("UPDATE access_grants SET valid_from = now() + interval '1 hour' WHERE grant_id = $1", [regrantA]);
        list = JSON.parse(await (await fetchList()).text());
        assert.deepEqual(list.userIds, [userBle.a, userBle.b].sort((x, y) => x - y));

        // B enabled again with a valid grant: off the list. (Re-enabling an account does not change what the
        // grant allows, so a credential from before is no more than B may do now.)
        await pool.query("UPDATE users SET account_status = 'active', updated_at = now() WHERE user_id = $1", [userB]);
        list = JSON.parse(await (await fetchList()).text());
        assert.deepEqual(list.userIds, [userBle.a]);
      } finally {
        await pool.query("DELETE FROM access_grants WHERE grant_id = ANY($1)", [[regrantA, regrantB]]);
        await pool.query("UPDATE users SET account_status = 'disabled', updated_at = now() WHERE user_id = $1", [userB]);
      }
    });

    // Second review of PR #38: revoke, then at once a re-grant with a more restrictive schedule. A credential
    // issued under the old grant may still work for up to 60 s, so the user must stay on the list until then.
    test("revoke followed at once by a restrictive re-grant: listed until the old credentials expired", async () => {
      await pool.query("UPDATE users SET updated_at = now() - interval '1 day' WHERE user_id = $1", [userB]);
      await pool.query("UPDATE access_grants SET revoked_at = now() WHERE user_id = $1", [userA]);
      const regrant = randomUUID();
      try {
        await pool.query(
          `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id, schedule_rule)
           VALUES ($1, $2, $3, 'member', now(), $4, '{"days":["SUN"],"startTime":"03:00","endTime":"03:05"}')`,
          [regrant, userA, doorId, adminId],
        );
        let list = JSON.parse(await (await fetchList()).text());
        assert.deepEqual(list.userIds, [userBle.a], "just revoked: an old credential could still open the door");
        await pool.query("UPDATE access_grants SET revoked_at = now() - interval '80 seconds' WHERE user_id = $1 AND grant_id <> $2", [userA, regrant]);
        list = JSON.parse(await (await fetchList()).text());
        assert.deepEqual(list.userIds, [userBle.a], "80 s: still inside the 60 s + 30 s margin");
        await pool.query("UPDATE access_grants SET revoked_at = now() - interval '100 seconds' WHERE user_id = $1 AND grant_id <> $2", [userA, regrant]);
        list = JSON.parse(await (await fetchList()).text());
        assert.deepEqual(list.userIds, [], "every credential from the old grant has expired; the new grant applies");
      } finally {
        await pool.query("DELETE FROM access_grants WHERE grant_id = $1", [regrant]);
      }
    });

    // Review of PR #38: never leave out a user whose credential may still work. More than 256 such users is a
    // 503; the door keeps its old list.
    test("256 users are signed; 257 revoked just now give 503; older ones may be left out", async () => {
      await pool.query("UPDATE access_grants SET revoked_at = now() - interval '1 day' WHERE user_id = $1", [userA]);
      await pool.query("UPDATE users SET updated_at = now() - interval '1 day' WHERE user_id = $1", [userB]);
      const many = Array.from({ length: 257 }, () => randomUUID());
      try {
        await pool.query(
          `INSERT INTO users (user_id, email, email_normalized, system_role)
           SELECT id, 'cap-' || id || '@example.com', 'cap-' || id || '@example.com', 'member' FROM unnest($1::uuid[]) id`,
          [many.slice(0, 256)],
        );
        await pool.query(
          `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id,
             grant_status, revoked_at)
           SELECT gen_random_uuid(), id, $2, 'member', now() - interval '1 day', $3, 'revoked', now()
           FROM unnest($1::uuid[]) id`,
          [many.slice(0, 256), doorId, adminId],
        );
        const full = await fetchList();
        assert.equal(full.status, 200);
        assert.equal(JSON.parse(await full.text()).userIds.length, 256);

        await pool.query(
          "INSERT INTO users (user_id, email, email_normalized, system_role) VALUES ($1, $2, $2, 'member')",
          [many[256], `cap-${many[256]}@example.com`],
        );
        await pool.query(
          `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id,
             grant_status, revoked_at) VALUES (gen_random_uuid(), $1, $2, 'member', now() - interval '1 day', $3, 'revoked', now())`,
          [many[256], doorId, adminId],
        );
        const signs = ce.calls.filter((c) => c === "sign").length;
        const over = await fetchList();
        assert.equal(over.status, 503);
        assert.equal((await over.json()).error.code, "REVOCATION_LIST_TOO_LARGE");
        assert.equal(ce.calls.filter((c) => c === "sign").length, signs, "a cut list is never signed");

        // The same 257 revoked 2 minutes ago, plus A just now: every credential of the 257 has expired, so the
        // newest 256 (with A) are signed. Leaving out the oldest cannot let anyone in (second review of #38).
        await pool.query("UPDATE access_grants SET revoked_at = now() - interval '2 minutes' WHERE user_id = ANY($1)", [many]);
        await pool.query("UPDATE access_grants SET revoked_at = now() WHERE user_id = $1", [userA]);
        const trimmed = await fetchList();
        assert.equal(trimmed.status, 200);
        const ids = JSON.parse(await trimmed.text()).userIds;
        assert.equal(ids.length, 256);
        assert.ok(ids.includes(userBle.a), "the user revoked just now is on the list");
      } finally {
        await pool.query("DELETE FROM access_grants WHERE user_id = ANY($1)", [many]);
        await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [many]);
      }
    });

    test("a revoked device gets no answer (404)", async () => {
      await pool.query("UPDATE door_devices SET device_status = 'revoked' WHERE device_id = $1", [deviceId]);
      assert.equal((await fetchList()).status, 404);
      assert.equal((await upload(batch([record(9)]))).status, 404);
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
