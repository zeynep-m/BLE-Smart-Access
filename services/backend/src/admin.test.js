// Doors, permissions and access logs against a real PostgreSQL database with migrations
// 0001, 0003, 0004 and 0005 applied:
//   $env:TEST_DATABASE_URL="postgres://postgres:postgres@localhost:5432/ble_access"; npm test
// Without TEST_DATABASE_URL these tests are skipped.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { createAdminRoutes } from "./admin-routes.js";
import { createAuth } from "./auth/index.js";
import { createJwtKeys, generateTestKey } from "./auth/jwt.js";
import { hashPassword } from "./auth/passwords.js";
import { createPgAuthStore } from "./auth/pg-store.js";
import { createPgUserStore } from "./users/pg-store.js";
import { createUserService } from "./users/service.js";

const url = process.env.TEST_DATABASE_URL;
const PASSWORD = "correct horse battery";
const MASTER_KEY = Buffer.alloc(32, 0x42);
const expectedDoorKey = (bleId) => createHmac("sha256", MASTER_KEY).update(`ce-door-key/v1/${bleId}`).digest("hex");

// Stand-in for the CE security service's POST /internal/v1/doors/key (contracts/api/ce-security-internal.md).
function startFakeCe() {
  const state = { down: false, calls: 0 };
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    state.calls += 1;
    if (state.down || request.headers["x-internal-token"] !== "test-internal") {
      response.writeHead(state.down ? 500 : 401).end();
      return;
    }
    const { door_ble_id: bleId } = JSON.parse(raw);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ door_ble_id: bleId, key_id: "ce-door-key/v1", door_key: expectedDoorKey(bleId) }));
  });
  return { server, state };
}

describe("doors, permissions and access logs (PostgreSQL)", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  let pool;
  let server;
  let baseUrl;
  let token;
  let userToken;
  let fakeCe;
  const savedEnv = { url: process.env.CE_SECURITY_URL, token: process.env.CE_INTERNAL_TOKEN };
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const memberId = randomUUID();
  const doorIds = [];
  const extraUserIds = [];
  const deviceRef = (n) => `ACD-${String((Number.parseInt(tag, 16) % 8000) + 1000 + n).padStart(4, "0")}`;

  async function call(method, path, { body, as = token } = {}) {
    const headers = { "content-type": "application/json" };
    if (as) headers.authorization = `Bearer ${as}`;
    const response = await fetch(baseUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  }

  before(async () => {
    fakeCe = startFakeCe();
    await new Promise((resolve) => fakeCe.server.listen(0, resolve));
    // The door handlers use the default CE client, which reads these variables.
    process.env.CE_SECURITY_URL = `http://localhost:${fakeCe.server.address().port}`;
    process.env.CE_INTERNAL_TOKEN = "test-internal";
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
    const hash = await hashPassword(PASSWORD);
    await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, display_name, system_role, password_hash) VALUES
       ($1, $3, $3, 'Test Admin', 'admin', $5), ($2, $4, $4, 'Test Member', 'member', $5)`,
      [adminId, memberId, `admin-${tag}@example.com`, `member-${tag}@example.com`, hash],
    );
    const { authService, handleAuthRoute } = createAuth({
      store: createPgAuthStore(pool),
      keys: createJwtKeys([generateTestKey("test")]),
    });
    const handleAdminRoute = createAdminRoutes({ authService, pool });
    server = createServer(async (request, response) => {
      if (await handleAuthRoute(request, response)) return;
      if (await handleAdminRoute(request, response)) return;
      response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
    const login = (email, client) =>
      call("POST", "/api/v1/auth/login", { as: null, body: { email, password: PASSWORD, client } });
    token = (await login(`admin-${tag}@example.com`, "dashboard")).body.accessToken;
    userToken = (await login(`member-${tag}@example.com`, "mobile")).body.accessToken;
  });

  after(async () => {
    await pool.query("DELETE FROM access_events WHERE door_id = ANY($1)", [doorIds]);
    await pool.query("DELETE FROM access_grants WHERE door_id = ANY($1)", [doorIds]);
    await pool.query("DELETE FROM credential_issuances WHERE door_id = ANY($1)", [doorIds]);
    await pool.query("DELETE FROM door_devices WHERE door_id = ANY($1)", [doorIds]);
    await pool.query("DELETE FROM doors WHERE door_id = ANY($1)", [doorIds]);
    await pool.query("DELETE FROM admin_audit_events WHERE actor_user_id = $1", [adminId]);
    await pool.query("DELETE FROM refresh_tokens WHERE user_id = ANY($1)", [[adminId, memberId]]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[adminId, memberId, ...extraUserIds]]);
    server.close();
    fakeCe.server.close();
    for (const [key, value] of [["CE_SECURITY_URL", savedEnv.url], ["CE_INTERNAL_TOKEN", savedEnv.token]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await pool.end();
  });

  test("routes need a dashboard admin", async () => {
    for (const path of ["/api/v1/doors", "/api/v1/permissions", "/api/v1/access-logs"]) {
      assert.equal((await call("GET", path, { as: null })).status, 401, path);
      assert.equal((await call("GET", path, { as: userToken })).status, 403, path);
    }
  });

  describe("doors", () => {
    let door;

    test("create returns the door with defaults, ble id and location header", async () => {
      const res = await call("POST", "/api/v1/doors", {
        body: { name: ` Lab ${tag} `, location: "Building B", deviceId: deviceRef(0) },
      });
      assert.equal(res.status, 201);
      door = res.body;
      doorIds.push(door.id);
      assert.equal(res.headers.get("location"), `/api/v1/doors/${door.id}`);
      assert.deepEqual(
        { name: door.name, deviceId: door.deviceId, offlineMode: door.offlineMode, rssiThreshold: door.rssiThreshold,
          failMode: door.failMode, status: door.status, online: door.connectivity.online, deviceActive: door.deviceActive },
        { name: `Lab ${tag}`, deviceId: deviceRef(0), offlineMode: "enabled", rssiThreshold: -70,
          failMode: "fail_secure", status: "active", online: false, deviceActive: true },
      );
      assert.equal(typeof door.bleId, "number");
      // Credential v1: the door key comes from CE for this bleId, is shown once and never stored.
      assert.equal(door.doorKey, expectedDoorKey(door.bleId));
      const stored = await pool.query(
        "SELECT to_jsonb(dev) AS row FROM door_devices dev WHERE door_id = $1", [door.id],
      );
      assert.equal(stored.rows[0].row.key_id, "ce-door-key/v1");
      assert.ok(!JSON.stringify(stored.rows[0].row).includes(door.doorKey), "the key itself is not stored");
      const again = await call("GET", `/api/v1/doors/${door.id}`);
      assert.equal(again.body.doorKey, undefined, "never returned again");
    });

    test("without the CE service no door is created (503)", async () => {
      fakeCe.state.down = true;
      try {
        const res = await call("POST", "/api/v1/doors", { body: { name: `No key ${tag}`, deviceId: deviceRef(9) } });
        assert.equal(res.status, 503);
      } finally {
        fakeCe.state.down = false;
      }
      const { rows } = await pool.query("SELECT 1 FROM doors WHERE display_name = $1", [`No key ${tag}`]);
      assert.equal(rows.length, 0, "rolled back");
    });

    test("same device twice gives 409; invalid body gives 400 with all fields", async () => {
      const dup = await call("POST", "/api/v1/doors", { body: { name: "Copy", deviceId: deviceRef(0) } });
      assert.equal(dup.status, 409);
      const bad = await call("POST", "/api/v1/doors", {
        body: { name: "", deviceId: "X1", rssiThreshold: 5, failMode: "none", offlineMode: "maybe", extra: 1 },
      });
      assert.equal(bad.status, 400);
      assert.deepEqual(bad.body.error.details.map((d) => d.field).sort(),
        ["deviceId", "extra", "failMode", "name", "offlineMode", "rssiThreshold"]);
    });

    test("list pages newest first and filters by online", async () => {
      const second = await call("POST", "/api/v1/doors", { body: { name: `Second ${tag}`, deviceId: deviceRef(1) } });
      doorIds.push(second.body.id);
      const first = await call("GET", "/api/v1/doors?limit=1");
      assert.equal(first.body.data.length, 1);
      assert.ok(first.body.page.nextCursor);
      const next = await call("GET", `/api/v1/doors?limit=1&cursor=${first.body.page.nextCursor}`);
      assert.notEqual(next.body.data[0]?.id, first.body.data[0].id);
      const online = await call("GET", "/api/v1/doors?online=true&limit=200");
      assert.ok(!online.body.data.some((d) => doorIds.includes(d.id)));
      assert.equal((await call("GET", "/api/v1/doors?online=maybe")).status, 400);
    });

    test("search and status filters apply before pagination", async () => {
      const query = encodeURIComponent(tag);
      const first = await call("GET", `/api/v1/doors?q=${query}&status=active&limit=1`);
      assert.equal(first.status, 200);
      assert.equal(first.body.data.length, 1);
      assert.ok(first.body.page.nextCursor);
      const next = await call("GET", `/api/v1/doors?q=${query}&status=active&limit=1&cursor=${encodeURIComponent(first.body.page.nextCursor)}`);
      assert.equal(next.body.data.length, 1);
      assert.notEqual(next.body.data[0].id, first.body.data[0].id);
      assert.ok(next.body.data[0].name.includes(tag));
      const byDevice = await call("GET", `/api/v1/doors?q=${deviceRef(0)}`);
      assert.ok(byDevice.body.data.some((item) => item.id === door.id));
      const byId = await call("GET", `/api/v1/doors?q=${door.id}`);
      assert.ok(byId.body.data.some((item) => item.id === door.id));
      const byLocation = await call("GET", "/api/v1/doors?q=BUILDING%20B");
      assert.ok(byLocation.body.data.some((item) => item.id === door.id));
      const literal = await call("GET", "/api/v1/doors?q=%25");
      assert.ok(!literal.body.data.some((item) => doorIds.includes(item.id)));
      assert.equal((await call("GET", "/api/v1/doors?status=invalid")).status, 400);
      assert.equal((await call("GET", `/api/v1/doors?q=${"x".repeat(161)}`)).status, 400);
    });

    test("forged cursors and impossible dates are 400, never a database error (review of #36)", async () => {
      const forge = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
      const cursors = [
        forge({ t: "2026-11-21T10:00:00.000000Z", i: "-".repeat(36) }), // passed the old UUID-looking check
        forge({ t: "2026-11-21T10:00:00.000000Z", i: "not-a-uuid" }),
        forge({ t: "2026-02-30T10:00:00Z", i: randomUUID() }), // Date.parse accepts it, PostgreSQL does not
        forge({ t: "2026-11-21T24:00:00Z", i: randomUUID() }),
      ];
      for (const path of ["/api/v1/doors", "/api/v1/permissions", "/api/v1/access-logs"]) {
        for (const cursor of cursors) {
          const res = await call("GET", `${path}?cursor=${cursor}`);
          assert.equal(res.status, 400, `${path} ${Buffer.from(cursor, "base64url")}`);
          assert.equal(res.body.error.details[0].field, "cursor");
        }
      }
      for (const date of ["2026-02-30T00:00:00Z", "2026-04-31T00:00:00Z", "2026-11-21T24:00:00Z", "0000-01-01T00:00:00Z"]) {
        assert.equal((await call("GET", `/api/v1/access-logs?from=${date}`)).status, 400, date);
      }
    });

    test("a recent device sync makes the door online", async () => {
      await pool.query(
        "UPDATE door_devices SET last_sync_at = now(), firmware_version = '1.2.3' WHERE door_id = $1", [door.id]);
      const res = await call("GET", `/api/v1/doors/${door.id}`);
      assert.deepEqual(res.body.connectivity, {
        online: true, lastSyncAt: res.body.connectivity.lastSyncAt, firmwareVersion: "1.2.3" });
    });

    test("update settings and replace the device (old one kept as revoked history)", async () => {
      const res = await call("PATCH", `/api/v1/doors/${door.id}`, {
        body: { rssiThreshold: -60, failMode: "fail_safe", status: "maintenance", deviceId: deviceRef(2) },
      });
      assert.equal(res.status, 200);
      assert.deepEqual(
        { rssi: res.body.rssiThreshold, fail: res.body.failMode, status: res.body.status, device: res.body.deviceId },
        { rssi: -60, fail: "fail_safe", status: "maintenance", device: deviceRef(2) });
      const { rows } = await pool.query(
        "SELECT device_ref, device_status FROM door_devices WHERE door_id = $1 ORDER BY created_at", [door.id]);
      assert.deepEqual(rows, [
        { device_ref: deviceRef(0), device_status: "revoked" },
        { device_ref: deviceRef(2), device_status: "active" },
      ]);
      assert.equal((await call("PATCH", `/api/v1/doors/${door.id}`, { body: {} })).status, 400);
      assert.equal((await call("PATCH", `/api/v1/doors/${door.id}`, { body: { deviceId: deviceRef(1) } })).status, 409);
    });

    test("get unknown door gives 404; DELETE disables, revokes device, is repeatable", async () => {
      assert.equal((await call("GET", `/api/v1/doors/${randomUUID()}`)).status, 404);
      assert.equal((await call("GET", "/api/v1/doors/not-a-uuid")).status, 404);
      // A PATCH disable keeps the device active, so clients still offer DELETE (deviceActive).
      const patched = await call("PATCH", `/api/v1/doors/${door.id}`, { body: { status: "disabled" } });
      assert.equal(patched.status, 200);
      assert.deepEqual([patched.body.status, patched.body.deviceActive], ["disabled", true]);
      assert.equal((await call("DELETE", `/api/v1/doors/${door.id}`)).status, 204);
      const after = await call("GET", `/api/v1/doors/${door.id}`);
      assert.equal(after.body.status, "disabled");
      assert.equal(after.body.deviceActive, false);
      const disabled = await call("GET", `/api/v1/doors?q=${door.id}&status=disabled`);
      assert.ok(disabled.body.data.some((item) => item.id === door.id));
      const active = await call("GET", `/api/v1/doors?q=${door.id}&status=active`);
      assert.ok(!active.body.data.some((item) => item.id === door.id));
      const { rows } = await pool.query(
        "SELECT count(*)::int AS active FROM door_devices WHERE door_id = $1 AND device_status = 'active'", [door.id]);
      assert.equal(rows[0].active, 0);
      assert.equal((await call("DELETE", `/api/v1/doors/${door.id}`)).status, 204);
      const reactivate = await call("PATCH", `/api/v1/doors/${door.id}`, { body: { status: "active" } });
      assert.equal(reactivate.status, 409, "a door without an active device cannot be reactivated");
      const withDevice = await call("PATCH", `/api/v1/doors/${door.id}`, { body: { status: "active", deviceId: deviceRef(3) } });
      assert.equal(withDevice.status, 200);
      assert.equal(withDevice.body.deviceId, deviceRef(3));
      assert.equal(withDevice.body.deviceActive, true);
      assert.equal((await call("DELETE", `/api/v1/doors/${door.id}`)).status, 204);
      assert.ok((await pool.query("SELECT 1 FROM admin_audit_events WHERE entity_id = $1 AND action_code = 'door.disable'",
        [door.id])).rowCount >= 1);
    });
  });

  describe("permissions", () => {
    let doorId;
    let permission;
    const weekdays = { days: ["MON", "TUE", "WED"], startTime: "08:00", endTime: "18:00" };

    before(async () => {
      const res = await call("POST", "/api/v1/doors", { body: { name: `Perm door ${tag}`, deviceId: deviceRef(5) } });
      doorId = res.body.id;
      doorIds.push(doorId);
    });

    test("create with schedule and window", async () => {
      const res = await call("POST", "/api/v1/permissions", {
        body: { userId: memberId, doorId, schedule: weekdays, validUntil: "2099-01-01T00:00:00Z" },
      });
      assert.equal(res.status, 201);
      permission = res.body;
      assert.equal(res.headers.get("location"), `/api/v1/permissions/${permission.id}`);
      assert.deepEqual(permission.schedule, { ...weekdays, timezone: "Europe/Istanbul" });
      assert.equal(permission.createdBy, adminId);
      assert.equal(permission.validUntil, "2099-01-01T00:00:00.000Z");
      // The CE policy engine reads this column in the contract's Schedule format: stored exactly as sent.
      const { rows } = await pool.query("SELECT schedule_rule FROM access_grants WHERE grant_id = $1", [permission.id]);
      assert.deepEqual(rows[0].schedule_rule, weekdays);
    });

    test("second active permission for the same user and door gives 409", async () => {
      const res = await call("POST", "/api/v1/permissions", { body: { userId: memberId, doorId } });
      assert.equal(res.status, 409);
    });

    test("unknown user or door gives 404; bad schedule gives 400", async () => {
      assert.equal((await call("POST", "/api/v1/permissions", { body: { userId: randomUUID(), doorId } })).status, 404);
      assert.equal((await call("POST", "/api/v1/permissions", { body: { userId: memberId, doorId: randomUUID() } })).status, 404);
      const bad = await call("POST", "/api/v1/permissions", {
        body: { userId: memberId, doorId, schedule: { days: ["FUNDAY"], startTime: "9:00", endTime: "08:00", timezone: "Mars/Base" },
          validFrom: "2099-02-01T00:00:00Z", validUntil: "2099-01-01T00:00:00Z" },
      });
      assert.equal(bad.status, 400);
      assert.ok(bad.body.error.details.length >= 3);
    });

    test("list filters by user, door and active", async () => {
      const mine = await call("GET", `/api/v1/permissions?userId=${memberId}&doorId=${doorId}`);
      assert.deepEqual(mine.body.data.map((p) => p.id), [permission.id]);
      assert.equal((await call("GET", `/api/v1/permissions?doorId=${doorId}&active=true`)).body.data.length, 1);
      assert.equal((await call("GET", `/api/v1/permissions?doorId=${doorId}&active=false`)).body.data.length, 0);
      assert.equal((await call("GET", "/api/v1/permissions?userId=nope")).status, 400);
    });

    test("update schedule to 24/7 and shorten the window", async () => {
      const res = await call("PATCH", `/api/v1/permissions/${permission.id}`, {
        body: { schedule: null, validUntil: "2098-01-01T00:00:00Z" },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.schedule, null);
      assert.equal(res.body.validUntil, "2098-01-01T00:00:00.000Z");
      const bad = await call("PATCH", `/api/v1/permissions/${permission.id}`, { body: { validUntil: "2000-01-01T00:00:00Z" } });
      assert.equal(bad.status, 400);
    });

    // Review of PR #36: narrowing a permission invalidates credentials issued under the old rules.
    test("PATCH that narrows a permission revokes open credentials and bumps the door's version; widening does not", async () => {
      const deviceId = (await pool.query("SELECT device_id FROM door_devices WHERE door_id = $1", [doorId])).rows[0].device_id;
      const issue = async () => {
        const credentialId = randomUUID();
        await pool.query(
          `INSERT INTO credential_issuances (credential_id, user_id, door_id, device_id, challenge_digest, issued_at,
             expires_at, policy_version, key_id) VALUES ($1, $2, $3, $4, '\\x00', now(), now() + interval '1 minute', 1, 'k')`,
          [credentialId, memberId, doorId, deviceId]);
        return credentialId;
      };
      const status = async (credentialId) =>
        (await pool.query("SELECT credential_status FROM credential_issuances WHERE credential_id = $1", [credentialId])).rows[0].credential_status;
      const version = async () =>
        Number((await pool.query("SELECT policy_version FROM door_devices WHERE device_id = $1", [deviceId])).rows[0].policy_version);
      const restrictedAt = async () =>
        (await pool.query("SELECT restricted_at FROM access_grants WHERE grant_id = $1", [permission.id])).rows[0].restricted_at;
      const patch = (body) => call("PATCH", `/api/v1/permissions/${permission.id}`, { body });
      // Start from 24/7, no end.
      assert.equal((await patch({ schedule: null, validUntil: null })).status, 200);
      await pool.query("UPDATE access_grants SET restricted_at = NULL WHERE grant_id = $1", [permission.id]);
      await pool.query("UPDATE credential_issuances SET credential_status = 'revoked' WHERE user_id = $1 AND credential_status = 'issued'", [memberId]);

      const narrowing = [
        { schedule: { days: ["MON", "TUE"], startTime: "08:00", endTime: "18:00", timezone: "UTC" } }, // 24/7 -> a schedule
        { schedule: { days: ["MON"], startTime: "08:00", endTime: "18:00", timezone: "UTC" } }, // a different schedule
        { validUntil: "2097-01-01T00:00:00Z" }, // an end where there was none
        { validUntil: "2096-01-01T00:00:00Z" }, // an earlier end
        { validFrom: new Date(Date.now() + 3_600_000).toISOString() }, // a later start
      ];
      for (const body of narrowing) {
        const credentialId = await issue();
        const before = await version();
        assert.equal((await patch(body)).status, 200, JSON.stringify(body));
        assert.equal(await status(credentialId), "revoked", JSON.stringify(body));
        assert.equal(await version(), before + 1, JSON.stringify(body));
        assert.ok(await restrictedAt(), JSON.stringify(body));
      }

      await pool.query("UPDATE access_grants SET restricted_at = NULL WHERE grant_id = $1", [permission.id]);
      const widening = [
        { validFrom: new Date(Date.now() - 3_600_000).toISOString() }, // an earlier start
        { validUntil: "2098-01-01T00:00:00Z" }, // a later end
        { validUntil: null }, // no end
        { schedule: null }, // 24/7
        { schedule: null }, // no change
      ];
      for (const body of widening) {
        const credentialId = await issue();
        const before = await version();
        assert.equal((await patch(body)).status, 200, JSON.stringify(body));
        assert.equal(await status(credentialId), "issued", JSON.stringify(body));
        assert.equal(await version(), before, JSON.stringify(body));
        await pool.query("UPDATE credential_issuances SET credential_status = 'revoked' WHERE credential_id = $1", [credentialId]);
      }
      assert.equal(await restrictedAt(), null);
    });

    test("DELETE revokes the grant and the user's open credentials for that door", async () => {
      const deviceId = (await pool.query("SELECT device_id FROM door_devices WHERE door_id = $1", [doorId])).rows[0].device_id;
      const credentialId = randomUUID();
      await pool.query(
        `INSERT INTO credential_issuances (credential_id, user_id, door_id, device_id, challenge_digest, issued_at,
           expires_at, policy_version, key_id) VALUES ($1, $2, $3, $4, '\\x00', now(), now() + interval '1 minute', 1, 'k')`,
        [credentialId, memberId, doorId, deviceId]);
      const version = async () =>
        Number((await pool.query("SELECT policy_version FROM door_devices WHERE device_id = $1", [deviceId])).rows[0].policy_version);
      const before = await version();
      assert.equal((await call("DELETE", `/api/v1/permissions/${permission.id}`)).status, 204);
      const { rows } = await pool.query("SELECT credential_status FROM credential_issuances WHERE credential_id = $1", [credentialId]);
      assert.equal(rows[0].credential_status, "revoked");
      assert.equal(await version(), before + 1, "door gets a new revocation-list version");
      assert.equal((await call("GET", `/api/v1/permissions/${permission.id}`)).status, 404);
      assert.equal((await call("DELETE", `/api/v1/permissions/${permission.id}`)).status, 404);
      const again = await call("POST", "/api/v1/permissions", { body: { userId: memberId, doorId } });
      assert.equal(again.status, 201, "a new permission is possible after revoking");
    });

    test("disabled user or disabled door gives 409", async () => {
      const disabledDoor = (await call("POST", "/api/v1/doors", { body: { name: `Off ${tag}`, deviceId: deviceRef(6) } })).body;
      doorIds.push(disabledDoor.id);
      await call("DELETE", `/api/v1/doors/${disabledDoor.id}`);
      assert.equal((await call("POST", "/api/v1/permissions", { body: { userId: memberId, doorId: disabledDoor.id } })).status, 409);
    });

    // Review of PR #36: a door that checks credentials offline only learns about a revocation through
    // its policy version, so the version must change together with the revocation, never on its own.
    test("revoking bumps the policy version only for that door, in the same transaction", async () => {
      const otherDoor = (await call("POST", "/api/v1/doors", { body: { name: `Other ${tag}`, deviceId: deviceRef(11) } })).body;
      doorIds.push(otherDoor.id);
      const versions = async () => {
        const { rows } = await pool.query(
          "SELECT door_id, policy_version FROM door_devices WHERE device_status = 'active' AND door_id = ANY($1)",
          [[doorId, otherDoor.id]],
        );
        return Object.fromEntries(rows.map((r) => [r.door_id, Number(r.policy_version)]));
      };
      const granted = (await call("POST", "/api/v1/permissions", { body: { userId: memberId, doorId: otherDoor.id } })).body;
      const before = await versions();

      // A failing revoke (audit insert breaks) rolls back the grant, the credentials and the version together.
      await pool.query(
        `CREATE OR REPLACE FUNCTION fail_audit_${tag}() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN RAISE EXCEPTION 'audit down'; END $$`,
      );
      await pool.query(
        `CREATE TRIGGER fail_audit_${tag} BEFORE INSERT ON admin_audit_events FOR EACH ROW
         WHEN (NEW.entity_id = '${granted.id}') EXECUTE FUNCTION fail_audit_${tag}()`,
      );
      try {
        assert.equal((await call("DELETE", `/api/v1/permissions/${granted.id}`)).status, 500);
      } finally {
        await pool.query(`DROP TRIGGER fail_audit_${tag} ON admin_audit_events`);
        await pool.query(`DROP FUNCTION fail_audit_${tag}()`);
      }
      assert.deepEqual(await versions(), before, "no version change without the revocation");
      assert.equal((await call("GET", `/api/v1/permissions/${granted.id}`)).status, 200, "grant still active");

      assert.equal((await call("DELETE", `/api/v1/permissions/${granted.id}`)).status, 204);
      const after = await versions();
      assert.equal(after[otherDoor.id], before[otherDoor.id] + 1);
      assert.equal(after[doorId], before[doorId], "other doors keep their version");
    });

    test("disabling a user bumps the policy version of every door the user had a grant for", async () => {
      const userId = randomUUID();
      await pool.query(
        "INSERT INTO users (user_id, email, email_normalized, display_name, system_role) VALUES ($1, $2, $2, 'Test Leaver', 'member')",
        [userId, `leaver-${tag}@example.com`],
      );
      extraUserIds.push(userId);
      const leaverDoor = (await call("POST", "/api/v1/doors", { body: { name: `Leaver ${tag}`, deviceId: deviceRef(12) } })).body;
      doorIds.push(leaverDoor.id);
      assert.equal((await call("POST", "/api/v1/permissions", { body: { userId, doorId: leaverDoor.id } })).status, 201);
      const version = async (id) =>
        Number((await pool.query(
          "SELECT policy_version FROM door_devices WHERE door_id = $1 AND device_status = 'active'", [id],
        )).rows[0].policy_version);
      const before = { leaver: await version(leaverDoor.id), other: await version(doorId) };
      await createUserService({ store: createPgUserStore(pool) }).deactivate(userId, { id: adminId });
      assert.equal(await version(leaverDoor.id), before.leaver + 1);
      assert.equal(await version(doorId), before.other, "doors without a grant for the user keep their version");
    });
  });

  describe("access logs", () => {
    let doorId;
    let bleId;
    const eventIds = {};

    before(async () => {
      const res = await call("POST", "/api/v1/doors", { body: { name: `Log door ${tag}`, deviceId: deviceRef(7) } });
      doorId = res.body.id;
      bleId = res.body.bleId;
      doorIds.push(doorId);
      const deviceId = (await pool.query("SELECT device_id FROM door_devices WHERE door_id = $1", [doorId])).rows[0].device_id;
      const events = [
        [1, memberId, "granted", "OK", "2026-11-20T10:00:00Z"],
        [2, memberId, "denied", "TOO_FAR", "2026-11-20T11:00:00Z"],
        [3, null, "denied", "BAD_SIGNATURE", "2026-11-20T12:00:00Z"],
      ];
      for (const [seq, userId, decision, reason, at] of events) {
        eventIds[seq] = randomUUID();
        await pool.query(
          `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, user_id, credential_ref, decision,
             reason_code, occurred_at_device) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [eventIds[seq], doorId, deviceId, seq, userId, userId ? randomUUID() : null, decision, reason, at]);
      }
    });

    test("lists newest first in the contract shape", async () => {
      const res = await call("GET", `/api/v1/access-logs?doorId=${doorId}`);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.data.map((l) => l.id), [`evt-${eventIds[3]}`, `evt-${eventIds[2]}`, `evt-${eventIds[1]}`]);
      const [unknown, denied, granted] = res.body.data;
      assert.equal(unknown.userId, null);
      assert.equal(unknown.reasonCode, "BAD_SIGNATURE");
      assert.equal(denied.decision, "DENIED");
      assert.equal(granted.decision, "GRANTED");
      assert.equal(granted.userName, "Test Member");
      assert.equal(granted.doorName, `Log door ${tag}`);
      assert.match(granted.credentialId, /^[0-9a-f]{32}$/);
      assert.deepEqual(
        { source: granted.source, review: granted.reviewStatus, risk: granted.riskScore, seq: granted.seq },
        { source: "device", review: "not_required", risk: null, seq: 1 });
    });

    test("filters: decision, user, time range and paging", async () => {
      const base = `/api/v1/access-logs?doorId=${doorId}`;
      assert.equal((await call("GET", `${base}&decision=DENIED`)).body.data.length, 2);
      assert.equal((await call("GET", `${base}&userId=${memberId}`)).body.data.length, 2);
      assert.deepEqual(
        (await call("GET", `${base}&from=2026-11-20T10:30:00Z&to=2026-11-20T11:30:00Z`)).body.data.map((l) => l.seq), [2]);
      const first = await call("GET", `${base}&limit=2`);
      assert.equal(first.body.data.length, 2);
      const second = await call("GET", `${base}&limit=2&cursor=${first.body.page.nextCursor}`);
      assert.deepEqual(second.body.data.map((l) => l.seq), [1]);
      assert.equal(second.body.page.nextCursor, null);
    });

    test("filters for data we do not store yet return an empty page; bad filters give 400", async () => {
      const base = `/api/v1/access-logs?doorId=${doorId}`;
      assert.equal((await call("GET", `${base}&source=issuance`)).body.data.length, 0);
      assert.equal((await call("GET", `${base}&reviewStatus=pending`)).body.data.length, 0);
      assert.equal((await call("GET", `${base}&minRiskScore=0.5`)).body.data.length, 0);
      for (const query of ["decision=maybe", "from=yesterday", "minRiskScore=2", "limit=0", "doorId=1"]) {
        assert.equal((await call("GET", `/api/v1/access-logs?${query}`)).status, 400, query);
      }
    });

    test("get one entry by id; unknown ids give 404", async () => {
      const res = await call("GET", `/api/v1/access-logs/evt-${eventIds[2]}`);
      assert.equal(res.status, 200);
      assert.equal(res.body.reasonCode, "TOO_FAR");
      assert.equal((await call("GET", `/api/v1/access-logs/evt-${randomUUID()}`)).status, 404);
      assert.equal((await call("GET", `/api/v1/access-logs/door-${bleId}-2`)).status, 404, "old id format is gone");
      assert.equal((await call("GET", "/api/v1/access-logs/dec-5")).status, 404);
      assert.equal((await call("GET", "/api/v1/access-logs/garbage")).status, 404);
    });

    // Review of PR #36: a replaced device starts its sequence again, so (door bleId, seq) is not unique.
    test("after a device replacement the same seq gives two entries with different ids", async () => {
      const replaced = await call("PATCH", `/api/v1/doors/${doorId}`, { body: { deviceId: deviceRef(8) } });
      assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
      const newDevice = (await pool.query(
        "SELECT device_id FROM door_devices WHERE door_id = $1 AND device_status = 'active'", [doorId])).rows[0].device_id;
      const reused = randomUUID();
      await pool.query(
        `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, decision, reason_code, occurred_at_device)
         VALUES ($1, $2, $3, 2, 'denied', 'WRONG_DOOR', '2026-11-21T09:00:00Z')`,
        [reused, doorId, newDevice]);
      const list = await call("GET", `/api/v1/access-logs?doorId=${doorId}`);
      const seqTwo = list.body.data.filter((l) => l.seq === 2);
      assert.deepEqual(seqTwo.map((l) => l.id), [`evt-${reused}`, `evt-${eventIds[2]}`]);
      assert.equal((await call("GET", `/api/v1/access-logs/evt-${eventIds[2]}`)).body.reasonCode, "TOO_FAR");
      assert.equal((await call("GET", `/api/v1/access-logs/evt-${reused}`)).body.reasonCode, "WRONG_DOOR");
    });

    // Review of PR #36: events inside the same millisecond must not be skipped between pages.
    test("paging keeps PostgreSQL's microseconds: every event of the same millisecond is returned once", async () => {
      const deviceId = (await pool.query(
        "SELECT device_id FROM door_devices WHERE door_id = $1 AND device_status = 'active'", [doorId])).rows[0].device_id;
      const times = ["2026-11-19T08:00:00.123401Z", "2026-11-19T08:00:00.123402Z", "2026-11-19T08:00:00.123403Z",
        "2026-11-19T08:00:00.123900Z", "2026-11-19T08:00:00.123000Z"];
      const sameMs = [];
      for (const [n, at] of times.entries()) {
        const id = randomUUID();
        sameMs.push(id);
        await pool.query(
          `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, decision, reason_code, occurred_at_device)
           VALUES ($1, $2, $3, $4, 'denied', 'TOO_FAR', $5)`,
          [id, doorId, deviceId, 100 + n, at]);
      }
      const base = `/api/v1/access-logs?doorId=${doorId}&from=2026-11-19T00:00:00Z&to=2026-11-19T23:59:59Z&limit=1`;
      const seen = [];
      let cursor = null;
      for (let page = 0; page < 10; page += 1) {
        const res = await call("GET", cursor ? `${base}&cursor=${cursor}` : base);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        seen.push(...res.body.data.map((l) => l.id));
        cursor = res.body.page.nextCursor;
        if (!cursor) break;
      }
      // Newest first: .123900, .123403, .123402, .123401, .123000.
      assert.deepEqual(seen, [3, 2, 1, 0, 4].map((n) => `evt-${sameMs[n]}`));
      const decoded = JSON.parse(Buffer.from(
        (await call("GET", base)).body.page.nextCursor, "base64url").toString("utf8"));
      assert.equal(decoded.t, "2026-11-19T08:00:00.123900Z");
    });
  });
});
