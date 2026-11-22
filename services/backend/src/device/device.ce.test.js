// SW-T35 door endpoints against the REAL CE security service (services/security), not a stand-in.
// Needs PostgreSQL (TEST_DATABASE_URL) and a running CE service in development mode:
//   cd services/security; $env:CE_DEV_MODE="1"; uvicorn ce_security.api.app:app --port 8100
//   $env:CE_TEST_URL="http://localhost:8100"; npm test
// The test plays the door: it derives the door key from CE's public development master key
// (ce_security/config.py) exactly like the firmware would hold it after provisioning.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { createCeClient } from "../ce/client.js";
import { createDeviceRoutes } from "./device-routes.js";

const dbUrl = process.env.TEST_DATABASE_URL;
const ceUrl = process.env.CE_TEST_URL;
const DEV_MASTER_KEY = createHash("sha256").update("ce-security development master key - not for production").digest();
const DEV_INTERNAL_TOKEN = "dev-internal-token";

const doorKeyFor = (doorId) => createHmac("sha256", DEV_MASTER_KEY).update(`ce-door-key/v2/${doorId}`).digest();
const mac = (key, label, body) => createHmac("sha256", key).update(`${label}\n${body}`).digest("hex");

describe("door sync against the real CE security service", {
  skip: !(dbUrl && ceUrl) && "TEST_DATABASE_URL and CE_TEST_URL are not both set",
}, () => {
  let pool;
  let server;
  let baseUrl;
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const userId = randomUUID();
  const doorId = randomUUID();
  const deviceId = randomUUID();
  const doorKey = doorKeyFor(doorId);

  const batch = (records, bootId = 2, uptime = 500_000) =>
    JSON.stringify({ type: "log-batch", door_id: doorId, boot_id: bootId, uptime_ms: uptime, records });
  const record = (seq, extra = {}) => ({
    seq, boot_id: 2, uptime_ms: 400_000 + seq * 1000, event: "granted", reason: "OK", user_id: userId,
    credential_id: null, rssi: -61, offline: false, ...extra,
  });
  const upload = (body, tagHex = mac(doorKey, "ce-logbatch/v2", body)) =>
    fetch(`${baseUrl}/api/v1/doors/${doorId}/logs`, {
      method: "POST", headers: { "content-type": "application/json", "x-ce-tag": tagHex }, body,
    });

  before(async () => {
    const health = await fetch(new URL("/healthz", ceUrl)).then((r) => r.json());
    assert.equal(health.key_id, "ce-door-key/v2");
    assert.equal(health.dev_mode, true, "this test needs CE_DEV_MODE=1 (public development key)");

    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: dbUrl });
    await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, system_role) VALUES ($1, $3, $3, 'admin'), ($2, $4, $4, 'member')`,
      [adminId, userId, `ce-admin-${tag}@example.com`, `ce-user-${tag}@example.com`],
    );
    await pool.query("INSERT INTO doors (door_id, display_name) VALUES ($1, $2)", [doorId, `CE door ${tag}`]);
    await pool.query(
      `INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version, key_id)
       VALUES ($1, $2, $3, 'active', 7, 'ce-door-key/v2')`,
      [deviceId, doorId, `CE-${tag}`],
    );
    await pool.query(
      `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id,
         grant_status, revoked_at)
       VALUES ($1, $2, $3, 'member', now() - interval '1 day', $4, 'revoked', now())`,
      [randomUUID(), userId, doorId, adminId],
    );
    const ce = createCeClient({ baseUrl: ceUrl, token: DEV_INTERNAL_TOKEN });
    const handle = createDeviceRoutes({ pool, ce });
    server = createServer(async (request, response) => {
      if (!(await handle(request, response))) response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
  });

  after(async () => {
    if (!pool) return;
    await pool.query("DELETE FROM access_events WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM access_grants WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM door_devices WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM doors WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[adminId, userId]]);
    server?.close();
    await pool.end();
  });

  test("a batch signed with the door key is verified by CE and stored", async () => {
    const res = await upload(batch([record(1), record(2, { event: "denied", reason: "TOO_FAR", rssi: -90 }),
      record(3, { offline: true, rssi: -61.4 })]));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ack_up_to: 3, accepted: 3, duplicates: 0 });
    const { rows } = await pool.query(
      `SELECT device_sequence::int AS seq, decision, reason_code, rssi_dbm, offline_review_required, time_source,
              device_boot_id, extract(epoch FROM received_at_server - occurred_at_device)::int AS age_s
       FROM access_events WHERE door_id = $1 ORDER BY device_sequence`,
      [doorId],
    );
    assert.deepEqual(rows.map((r) => [r.seq, r.decision, r.reason_code, r.rssi_dbm, r.offline_review_required]), [
      [1, "granted", "OK", -61, false], [2, "denied", "TOO_FAR", -90, false], [3, "granted", "OK", -61, true],
    ]);
    assert.ok(rows.every((r) => r.time_source === "device_uptime" && r.device_boot_id === 2));
    // uptime 500 000 ms at upload, record 1 at 401 000 ms: CE places it 99 s before receipt
    assert.equal(rows[0].age_s, 99);
  });

  test("the same batch again: CE gives the same event ids, nothing is stored twice", async () => {
    const res = await upload(batch([record(2), record(3), record(4, { boot_id: 1 })]));
    assert.deepEqual(await res.json(), { ack_up_to: 4, accepted: 1, duplicates: 2 });
    const { rows } = await pool.query("SELECT time_source FROM access_events WHERE door_id = $1 AND device_sequence = 4", [doorId]);
    assert.equal(rows[0].time_source, "server_receipt");
  });

  test("a batch signed with another door's key is refused (401)", async () => {
    const body = batch([record(9)]);
    const res = await upload(body, mac(doorKeyFor(randomUUID()), "ce-logbatch/v2", body));
    assert.equal(res.status, 401);
    const bad = await upload(body, mac(doorKey, "ce-revlist/v2", body)); // right key, wrong label
    assert.equal(bad.status, 401);
  });

  test("the revocation list is signed by CE for this door, nonce and policy version", async () => {
    const nonce = randomBytes(16).toString("hex");
    const res = await fetch(`${baseUrl}/api/v1/doors/${doorId}/revocations?nonce=${nonce}`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.equal(res.headers.get("x-ce-tag"), mac(doorKey, "ce-revlist/v2", body), "door can verify it");
    assert.deepEqual(JSON.parse(body), { type: "revocation-list", door_id: doorId, version: 7, nonce, user_ids: [userId] });
  });
});
