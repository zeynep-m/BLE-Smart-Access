// End to end (second review of PR #38): the backend, the REAL CE security service and CE's DoorSimulator
// (ce_security.sim.door, the reference for the firmware) syncing over HTTP like a real door.
// Credentials come from CE's policy engine (POST /internal/v1/access/check), as the app would get them.
// Needs PostgreSQL, the CE service in development mode and Python with services/security's requirements:
//   $env:TEST_DATABASE_URL="..."; $env:CE_TEST_URL="http://localhost:8100"; $env:CE_DOOR_SIM_PYTHON="python"; npm test
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { createCeClient } from "../ce/client.js";
import { createPermissionHandlers } from "../permissions/permissions.js";
import { createDeviceRoutes } from "./device-routes.js";

const dbUrl = process.env.TEST_DATABASE_URL;
const ceUrl = process.env.CE_TEST_URL;
const python = process.env.CE_DOOR_SIM_PYTHON;
const DEV_MASTER_KEY = createHash("sha256").update("ce-security development master key - not for production").digest();
const DEV_INTERNAL_TOKEN = "dev-internal-token";
const SECURITY_DIR = fileURLToPath(new URL("../../../security/", import.meta.url));
const DRIVER = fileURLToPath(new URL("../../test-support/door_sim_driver.py", import.meta.url));
const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

const ceHealth = ceUrl ? await fetch(new URL("/healthz", ceUrl)).then((r) => r.json()).catch(() => null) : null;
const skip = (!(dbUrl && ceUrl) && "TEST_DATABASE_URL and CE_TEST_URL are not both set") ||
  (!python && "CE_DOOR_SIM_PYTHON is not set") ||
  (ceHealth?.key_id !== "ce-door-key/v1" && `CE service is not credential v1 (key_id ${ceHealth?.key_id})`);

// Talks to door_sim_driver.py: one JSON line per command and answer.
function startDoor() {
  const child = spawn(python, [DRIVER], { env: { ...process.env, PYTHONPATH: SECURITY_DIR }, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    async send(cmd) {
      child.stdin.write(`${JSON.stringify(cmd)}\n`);
      const { value, done } = await lines.next();
      if (done) throw new Error(`door simulator stopped:\n${stderr}`);
      return JSON.parse(value);
    },
    stop: () => child.kill(),
  };
}

describe("door end to end: backend + real CE + CE DoorSimulator", { skip }, () => {
  let pool;
  let server;
  let door;
  let bleId;
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const doorId = randomUUID();
  const deviceId = randomUUID();
  const created = []; // user ids
  const ce = createCeClient({ baseUrl: ceUrl, token: DEV_INTERNAL_TOKEN });

  const addUser = async () => {
    const id = randomUUID();
    const { rows } = await pool.query(
      "INSERT INTO users (user_id, email, email_normalized, system_role) VALUES ($1, $2, $2, 'member') RETURNING ble_id",
      [id, `e2e-${id}@example.com`],
    );
    created.push(id);
    return { id, bleId: Number(rows[0].ble_id) };
  };
  const addGrant = async (userId, schedule = {}) => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id, schedule_rule)
       VALUES ($1, $2, $3, 'member', now() - interval '1 hour', $4, $5)`,
      [id, userId, doorId, adminId, JSON.stringify(schedule)],
    );
    return id;
  };
  // What the backend's revoke does: revoke the grant and bump the door's policy version.
  const revoke = async (grantId) => {
    await pool.query("UPDATE access_grants SET grant_status = 'revoked', revoked_at = now() WHERE grant_id = $1", [grantId]);
    await pool.query("UPDATE door_devices SET policy_version = policy_version + 1 WHERE device_id = $1", [deviceId]);
  };
  // Asks CE's policy engine for a credential for the door's current challenge, with the context from the database.
  async function credential(user) {
    const { challenge } = await door.send({ op: "challenge" });
    const device = (await pool.query("SELECT policy_version FROM door_devices WHERE device_id = $1", [deviceId])).rows[0];
    const grants = (await pool.query(
      `SELECT grant_id, grant_status, valid_from, valid_until, schedule_rule FROM access_grants WHERE user_id = $1 AND door_id = $2`,
      [user.id, doorId],
    )).rows;
    const res = await fetch(new URL("/internal/v1/access/check", ceUrl), {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": DEV_INTERNAL_TOKEN },
      body: JSON.stringify({
        user_id: user.id, door_id: doorId, device_challenge: challenge,
        context: {
          user: { user_id: user.id, ble_id: user.bleId, account_status: "active" },
          door: { door_id: doorId, ble_id: bleId, door_status: "active", device_id: deviceId, device_status: "active",
            policy_version: Number(device.policy_version) },
          grants: grants.map((g) => ({
            grant_id: g.grant_id, door_id: doorId, access_role: "member", grant_status: g.grant_status,
            valid_from: g.valid_from.toISOString(), valid_until: g.valid_until?.toISOString() ?? null, schedule_rule: g.schedule_rule,
          })),
          outstanding_credential: null,
        },
      }),
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  const present = (decision, rssi = -60) => door.send({ op: "present", blob: decision.credential.blob, rssi });
  // A schedule that excludes today (UTC), so CE denies OUTSIDE_SCHEDULE now.
  const notToday = () => ({ days: DAYS.filter((_, i) => i !== new Date().getUTCDay()), startTime: "00:00", endTime: "23:59", timezone: "UTC" });

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: dbUrl });
    await pool.query("INSERT INTO users (user_id, email, email_normalized, system_role) VALUES ($1, $2, $2, 'admin')",
      [adminId, `e2e-admin-${tag}@example.com`]);
    const { rows } = await pool.query(
      "INSERT INTO doors (door_id, display_name, offline_mode) VALUES ($1, $2, 'enabled') RETURNING ble_id",
      [doorId, `E2E door ${tag}`],
    );
    bleId = Number(rows[0].ble_id);
    await pool.query(
      `INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version, key_id)
       VALUES ($1, $2, $3, 'active', 1, 'ce-door-key/v1')`,
      [deviceId, doorId, `E2E-${tag}`],
    );
    // Generous limit: this test syncs often.
    const handle = createDeviceRoutes({ pool, ce, limitRevocations: () => {} });
    server = createServer(async (request, response) => {
      if (!(await handle(request, response))) response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    door = startDoor();
    const keyHex = createHmac("sha256", DEV_MASTER_KEY).update(`ce-door-key/v1/${bleId}`).digest("hex");
    await door.send({ op: "init", bleId, keyHex, dir: mkdtempSync(join(tmpdir(), "door-")), offlineMode: "enabled",
      backendUrl: `http://localhost:${server.address().port}` });
    assert.equal((await door.send({ op: "sync" })).ok, true);
  });

  after(async () => {
    door?.stop();
    server?.close();
    if (!pool) return;
    await pool.query("DELETE FROM access_events WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM access_grants WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM door_devices WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM doors WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM admin_audit_events WHERE actor_user_id = $1", [adminId]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[adminId, ...created]]);
    await pool.end();
  });

  test("revoke, then at once a re-grant with a restrictive schedule: the old credential no longer opens the door", async () => {
    const user = await addUser();
    const oldGrant = await addGrant(user.id); // 24/7
    const old = await credential(user);
    assert.equal(old.decision, "GRANTED");

    await revoke(oldGrant);
    await addGrant(user.id, notToday()); // re-grant at once, but not valid today
    const sync = await door.send({ op: "sync" });
    assert.equal(sync.ok, true);
    assert.ok(sync.revokedUserIds.includes(user.bleId), "still on the list: an old credential may still work");
    assert.deepEqual(await present(old), { ok: false, reason: "REVOKED", offline: false });
    const fresh = await credential(user);
    assert.deepEqual([fresh.decision, fresh.reason_code], ["DENIED", "OUTSIDE_SCHEDULE"], "the new grant rules now");

    // 2 minutes later: every credential from the old grant has expired, the user is off the list.
    await pool.query("UPDATE access_grants SET revoked_at = now() - interval '2 minutes' WHERE grant_id = $1", [oldGrant]);
    await door.send({ op: "advance", ms: 61_000 });
    const later = await door.send({ op: "sync" });
    assert.ok(!later.revokedUserIds.includes(user.bleId));
    assert.equal((await present(old)).reason, "STALE_CHALLENGE", "the old credential is dead by then");
  });

  // Review of PR #36 / #38: narrowing an existing permission in place (no revoke), through the real PATCH code.
  test("narrowing a permission: a credential issued before it no longer opens the door after the sync", async () => {
    const user = await addUser();
    const grantId = await addGrant(user.id); // 24/7
    const old = await credential(user);
    assert.equal(old.decision, "GRANTED");
    const versionBefore = Number((await pool.query("SELECT policy_version FROM door_devices WHERE device_id = $1", [deviceId])).rows[0].policy_version);

    const permissions = createPermissionHandlers({ pool });
    const res = await permissions.update({ id: grantId, body: { schedule: notToday() }, actor: { id: adminId } });
    assert.deepEqual(res.body.schedule.days, notToday().days);
    const versionAfter = Number((await pool.query("SELECT policy_version FROM door_devices WHERE device_id = $1", [deviceId])).rows[0].policy_version);
    assert.equal(versionAfter, versionBefore + 1, "the door gets a new revocation-list version");

    const sync = await door.send({ op: "sync" });
    assert.equal(sync.ok, true, sync.error);
    assert.ok(sync.revokedUserIds.includes(user.bleId), "listed while a credential from the old rules may live");
    assert.deepEqual(await present(old), { ok: false, reason: "REVOKED", offline: false });
    const fresh = await credential(user);
    assert.deepEqual([fresh.decision, fresh.reason_code], ["DENIED", "OUTSIDE_SCHEDULE"], "the new rules apply to new requests");

    // After 90 s no credential from the old rules is alive: the user leaves the list (the grant is still active).
    await pool.query("UPDATE access_grants SET restricted_at = now() - interval '2 minutes' WHERE grant_id = $1", [grantId]);
    await door.send({ op: "advance", ms: 61_000 });
    const later = await door.send({ op: "sync" });
    assert.ok(!later.revokedUserIds.includes(user.bleId));
    assert.equal((await present(old)).reason, "STALE_CHALLENGE");
  });

  test("without the narrowing fix the old credential would still open the door (control)", async () => {
    // Same setup, but the schedule is changed directly in the database without restricted_at or a version bump:
    // the door gets no new list and lets the old credential in. This is what the fix above prevents.
    const user = await addUser();
    const grantId = await addGrant(user.id);
    const old = await credential(user);
    await pool.query("UPDATE access_grants SET schedule_rule = $2 WHERE grant_id = $1", [grantId, JSON.stringify(notToday())]);
    const sync = await door.send({ op: "sync" });
    assert.ok(!sync.revokedUserIds.includes(user.bleId));
    assert.equal((await present(old)).ok, true);
  });

  test("overflow with offline mode enabled: no list is signed, and a revoked user still gets in only within 60 s", async () => {
    const revokedUser = await addUser();
    const grant = await addGrant(revokedUser.id);
    const valid = await addUser();
    await addGrant(valid.id);
    const beforeRevoke = await credential(revokedUser);
    assert.equal(beforeRevoke.decision, "GRANTED");

    // 257 more users revoked on this door right now, plus revokedUser: more than 256 with live credentials.
    const many = await Promise.all(Array.from({ length: 257 }, addUser));
    await pool.query(
      `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id, grant_status, revoked_at)
       SELECT gen_random_uuid(), id, $2, 'member', now() - interval '1 day', $3, 'revoked', now() FROM unnest($1::uuid[]) id`,
      [many.map((u) => u.id), doorId, adminId],
    );
    await revoke(grant);
    const sync = await door.send({ op: "sync" });
    assert.equal(sync.ok, false);
    assert.match(sync.error, /HTTP 503 .*REVOCATION_LIST_TOO_LARGE/);
    assert.ok(!sync.revokedUserIds.includes(revokedUser.bleId), "the door kept its old list");

    // The remaining exposure, the same as for any door that has not synced since the revoke: a credential
    // issued before it works until its challenge rotates out (<= 60 s). No new one is issued.
    assert.equal((await present(beforeRevoke)).ok, true);
    assert.equal((await credential(revokedUser)).decision, "DENIED");
    await door.send({ op: "advance", ms: 61_000 });
    assert.equal((await present(beforeRevoke)).reason, "STALE_CHALLENGE");

    // Still no list: after max_sync_age (10 min) the door is offline. Offline mode enabled lets valid users in
    // (flagged for review), but the revoked user has no credential to show.
    assert.equal((await door.send({ op: "advance", ms: 10 * 60_000 })).offline, true);
    assert.equal((await door.send({ op: "sync" })).ok, false);
    const validNow = await credential(valid);
    assert.deepEqual(await present(validNow), { ok: true, reason: "OK", offline: true });
    assert.equal((await credential(revokedUser)).decision, "DENIED");

    // Once those revokes are older than any live credential, the newest 256 are signed and the door is back.
    await pool.query("UPDATE access_grants SET revoked_at = now() - interval '2 minutes' WHERE door_id = $1 AND grant_status = 'revoked'", [doorId]);
    const back = await door.send({ op: "sync" });
    assert.equal(back.ok, true, back.error);
    assert.equal(back.revokedUserIds.length, 256);
    assert.equal((await door.send({ op: "advance", ms: 0 })).offline, false);
  });
});
