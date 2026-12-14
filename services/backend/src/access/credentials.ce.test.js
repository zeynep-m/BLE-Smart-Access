// SW-T13 end to end against the REAL CE security service (CE-T7 credential v1), not a stand-in:
// the phone asks for a credential, the door checks it with its own key, the door's log marks it consumed.
// Needs PostgreSQL (TEST_DATABASE_URL, migrations up to 0010) and the CE service in development mode:
//   cd services/security; $env:CE_DEV_MODE="1"; uvicorn ce_security.api.app:app --port 8100
//   $env:CE_TEST_URL="http://localhost:8100"; npm test
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { createCeClient } from "../ce/client.js";
import { createDeviceRoutes } from "../device/device-routes.js";
import { createCredentialRoutes } from "./credentials.js";

const dbUrl = process.env.TEST_DATABASE_URL;
const ceUrl = process.env.CE_TEST_URL;
const DEV_MASTER_KEY = createHash("sha256").update("ce-security development master key - not for production").digest();
const doorKeyFor = (bleId) => createHmac("sha256", DEV_MASTER_KEY).update(`ce-door-key/v1/${bleId}`).digest();
const mac = (key, label, data) => createHmac("sha256", key).update(`${label}\n${data}`).digest("hex");

const ceHealth = ceUrl ? await fetch(new URL("/healthz", ceUrl)).then((r) => r.json()).catch(() => null) : null;
const skipReason = !(dbUrl && ceUrl)
  ? "TEST_DATABASE_URL and CE_TEST_URL are not both set"
  : ceHealth?.key_id !== "ce-door-key/v1" && `CE service at CE_TEST_URL is not credential v1 (key_id ${ceHealth?.key_id})`;

describe("door credential flow against the real CE security service", { skip: skipReason }, () => {
  let pool;
  let server;
  let baseUrl;
  let doorBle;
  let userBle;
  const ce = createCeClient({ baseUrl: ceUrl, token: "dev-internal-token" });
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const userId = randomUUID();
  const strangerId = randomUUID();
  const nightId = randomUUID();
  const doorId = randomUUID();
  const deviceId = randomUUID();
  const authService = {
    async authenticate(token) {
      const [client, id] = token.split(":");
      return { claims: { client, sub: id }, user: { id } };
    },
  };
  const ask = (as, body) =>
    fetch(`${baseUrl}/api/v1/access/credentials`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer mobile:${as}` },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: dbUrl });
    const users = await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, system_role) VALUES
       ($1, $5, $5, 'admin'), ($2, $6, $6, 'member'), ($3, $7, $7, 'member'), ($4, $8, $8, 'member') RETURNING user_id, ble_id`,
      [adminId, userId, strangerId, nightId, `rc-a-${tag}@example.com`, `rc-u-${tag}@example.com`, `rc-s-${tag}@example.com`, `rc-n-${tag}@example.com`],
    );
    userBle = Number(users.rows.find((r) => r.user_id === userId).ble_id);
    const door = await pool.query("INSERT INTO doors (door_id, display_name) VALUES ($1, $2) RETURNING ble_id", [doorId, `RC door ${tag}`]);
    doorBle = Number(door.rows[0].ble_id);
    await pool.query(
      "INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version, key_id) VALUES ($1, $2, $3, 'active', 5, 'ce-door-key/v1')",
      [deviceId, doorId, `RC-${tag}`],
    );
    // userId: 24/7; nightId: only a one-minute window that is never now (CE schedule format).
    const hour = (new Date().getUTCHours() + 12) % 24;
    const night = { days: ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"], startTime: `${String(hour).padStart(2, "0")}:00`, endTime: `${String(hour).padStart(2, "0")}:01`, timezone: "UTC" };
    await pool.query(
      `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id, schedule_rule) VALUES
       ($1, $3, $5, 'member', now() - interval '1 day', $6, '{}'), ($2, $4, $5, 'member', now() - interval '1 day', $6, $7)`,
      [randomUUID(), randomUUID(), userId, nightId, doorId, adminId, JSON.stringify(night)],
    );
    const credentials = createCredentialRoutes({ pool, authService, ce });
    const devices = createDeviceRoutes({ pool, ce });
    server = createServer(async (request, response) => {
      if (await credentials(request, response)) return;
      if (await devices(request, response)) return;
      response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
  });

  after(async () => {
    if (!pool) return;
    const ids = [adminId, userId, strangerId, nightId];
    await pool.query("DELETE FROM access_decisions WHERE user_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM access_events WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM credential_issuances WHERE user_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM access_grants WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM door_devices WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM doors WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [ids]);
    server?.close();
    await pool.end();
  });

  test("granted credential verifies with the door key, carries user, door and challenge, and is consumed by the door log", async () => {
    const challenge = randomBytes(16);
    const res = await ask(userId, { doorId: doorBle, deviceChallenge: challenge.toString("base64url"), rssi: -59 });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const { credentialId, blob } = res.body.credential;

    // What the door does (contracts/credentials, 80 bytes big-endian).
    const raw = Buffer.from(blob, "base64url");
    assert.equal(raw.length, 80);
    const doorKey = doorKeyFor(doorBle);
    assert.ok(createHmac("sha256", doorKey).update(raw.subarray(0, 48)).digest().equals(raw.subarray(48)), "door accepts the tag");
    assert.ok(!createHmac("sha256", doorKeyFor(doorBle + 1)).update(raw.subarray(0, 48)).digest().equals(raw.subarray(48)), "another door does not");
    assert.equal(raw[0], 1, "credential version 1");
    assert.equal(raw.readUInt32BE(2), userBle);
    assert.equal(raw.readUInt32BE(6), doorBle);
    assert.ok(raw.subarray(10, 26).equals(challenge), "bound to the door's challenge");
    assert.equal(raw.subarray(26, 42).toString("hex"), credentialId);

    // A second request inside the 60 s: CE sees the outstanding credential.
    const again = await ask(userId, { doorId, deviceChallenge: randomBytes(16).toString("base64url") });
    assert.equal(again.status, 403);
    assert.equal(again.body.reasonCode, "OUTSTANDING_CREDENTIAL");

    // The door opens and uploads its record; the issuance becomes consumed.
    const body = JSON.stringify({
      type: "log-batch", doorId: doorBle, bootId: 1, uptimeMs: 10_000,
      records: [{ seq: 1, bootId: 1, uptimeMs: 9_000, event: "GRANTED", reason: "OK", userId: userBle, credentialId, rssi: -60, offline: false }],
    });
    const upload = await fetch(`${baseUrl}/api/v1/doors/${doorBle}/logs`, {
      method: "POST", headers: { "x-ce-tag": mac(doorKey, "ce-logbatch/v1", body) }, body,
    });
    assert.equal(upload.status, 200);
    const status = await pool.query("SELECT credential_status FROM credential_issuances WHERE user_id = $1", [userId]);
    assert.deepEqual(status.rows.map((r) => r.credential_status), ["consumed"]);
    const event = await pool.query("SELECT user_id, replace(credential_ref::text, '-', '') AS cred FROM access_events WHERE door_id = $1", [doorId]);
    assert.deepEqual(event.rows, [{ user_id: userId, cred: credentialId }]);
  });

  // SW-T40: the app lost the response and retries with the same requestId.
  test("a retry with the same requestId gets the same CE credential; once the door used it, a new one", async () => {
    const challenge = randomBytes(16).toString("base64url");
    const body = { doorId: doorBle, deviceChallenge: challenge, requestId: randomUUID() };
    const first = await ask(userId, body);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const again = await ask(userId, body);
    assert.deepEqual([again.status, again.body], [201, first.body]);
    const other = await ask(userId, { ...body, requestId: randomUUID() });
    assert.deepEqual([other.status, other.body.reasonCode], [403, "OUTSTANDING_CREDENTIAL"]);
    const { credentialId, blob } = first.body.credential;
    const raw = Buffer.from(blob, "base64url");
    assert.ok(createHmac("sha256", doorKeyFor(doorBle)).update(raw.subarray(0, 48)).digest().equals(raw.subarray(48)));

    const batch = JSON.stringify({
      type: "log-batch", doorId: doorBle, bootId: 1, uptimeMs: 20_000,
      records: [{ seq: 2, bootId: 1, uptimeMs: 19_000, event: "GRANTED", reason: "OK", userId: userBle, credentialId, rssi: -60, offline: false }],
    });
    const upload = await fetch(`${baseUrl}/api/v1/doors/${doorBle}/logs`, {
      method: "POST", headers: { "x-ce-tag": mac(doorKeyFor(doorBle), "ce-logbatch/v1", batch) }, body: batch,
    });
    assert.equal(upload.status, 200);
    const afterUse = await ask(userId, body);
    assert.equal(afterUse.status, 201);
    assert.notEqual(afterUse.body.credential.credentialId, credentialId, "a used credential is never handed out again");
    await pool.query("DELETE FROM credential_issuances WHERE user_id = $1 AND credential_status = 'issued'", [userId]);
  });

  test("CE's denials come through unchanged: no grant and outside schedule", async () => {
    const stranger = await ask(strangerId, { doorId, deviceChallenge: randomBytes(16).toString("base64url") });
    assert.deepEqual([stranger.status, stranger.body.reasonCode], [403, "NO_PERMISSION"]);
    const night = await ask(nightId, { doorId, deviceChallenge: randomBytes(16).toString("base64url") });
    assert.deepEqual([night.status, night.body.reasonCode], [403, "OUTSIDE_SCHEDULE"]);
    const rows = await pool.query(
      "SELECT reason_code FROM access_decisions WHERE user_id = ANY($1) AND decision = 'denied' ORDER BY decision_seq",
      [[strangerId, nightId]],
    );
    assert.deepEqual(rows.rows.map((r) => r.reason_code), ["NO_PERMISSION", "OUTSIDE_SCHEDULE"]);
  });

  // Review of PR #61: an unknown door bleId is DOOR_UNKNOWN from the real engine, not INVALID_REQUEST.
  test("an unknown door bleId or UUID gives DOOR_UNKNOWN from the real CE service", async () => {
    for (const door of [4_294_967_295, randomUUID()]) {
      const res = await ask(strangerId, { doorId: door, deviceChallenge: randomBytes(16).toString("base64url") });
      assert.deepEqual([res.status, res.body.reasonCode], [403, "DOOR_UNKNOWN"], String(door));
    }
  });
});
