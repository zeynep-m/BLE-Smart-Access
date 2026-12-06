// Review of PR #36: revoking a permission through the admin API must reach a door that checks
// credentials offline. Flow: admin revokes -> door syncs -> the signed list has a higher version and the
// user's bleId, so the door (CE sim/door.py, firmware) refuses that user with REVOKED from then on.
// The CE service is the same stand-in shape as device.test.js. Needs TEST_DATABASE_URL.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { createAdminRoutes } from "../admin-routes.js";
import { createAuth } from "../auth/index.js";
import { createJwtKeys, generateTestKey } from "../auth/jwt.js";
import { hashPassword } from "../auth/passwords.js";
import { createPgAuthStore } from "../auth/pg-store.js";
import { CeError } from "../ce/client.js";
import { createDeviceRoutes } from "./device-routes.js";

const url = process.env.TEST_DATABASE_URL;
const DOOR_KEY = Buffer.alloc(32, 0x5a);
const mac = (label, body) => createHmac("sha256", DOOR_KEY).update(`${label}\n${body}`).digest("hex");
const PASSWORD = "correct horse battery";

const ce = {
  async signRevocationList({ doorBleId, version, userBleIds, nonce, config, requestTag }) {
    if (requestTag !== mac("ce-revreq/v1", `${doorBleId}\n${nonce}`)) throw new CeError(401, { ok: false });
    const message = { type: "revocation-list", doorId: doorBleId, version, userIds: userBleIds, nonce };
    if (config) message.config = config;
    const body = JSON.stringify(message);
    return { door_ble_id: doorBleId, version, body, tag: mac("ce-revlist/v1", body) };
  },
};

describe("permission revoke reaches the door on its next sync (PostgreSQL)", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  let pool;
  let server;
  let baseUrl;
  let token;
  let doorBle;
  let memberBle;
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const memberId = randomUUID();
  const doorId = randomUUID();

  const call = async (method, path, body) => {
    const response = await fetch(baseUrl + path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  // What the door does on a sync: signed fetch with a fresh nonce, then it checks the tag of the answer.
  const doorSync = async () => {
    const nonce = randomBytes(16).toString("hex");
    const response = await fetch(`${baseUrl}/api/v1/doors/${doorBle}/revocations?nonce=${nonce}`, {
      headers: { "x-ce-tag": mac("ce-revreq/v1", `${doorBle}\n${nonce}`) },
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.equal(response.headers.get("x-ce-tag"), mac("ce-revlist/v1", body));
    return JSON.parse(body);
  };

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
    const hash = await hashPassword(PASSWORD);
    const users = await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, display_name, system_role, password_hash) VALUES
       ($1, $3, $3, 'Revoke Admin', 'admin', $5), ($2, $4, $4, 'Revoke Member', 'member', NULL)
       RETURNING user_id, ble_id`,
      [adminId, memberId, `revoke-admin-${tag}@example.com`, `revoke-member-${tag}@example.com`, hash],
    );
    memberBle = Number(users.rows.find((r) => r.user_id === memberId).ble_id);
    const door = await pool.query(
      "INSERT INTO doors (door_id, display_name) VALUES ($1, $2) RETURNING ble_id",
      [doorId, `Revoke door ${tag}`],
    );
    doorBle = Number(door.rows[0].ble_id);
    await pool.query(
      `INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version)
       VALUES ($1, $2, $3, 'active', 7)`,
      [randomUUID(), doorId, `REV-${tag}`],
    );
    const { authService, handleAuthRoute } = createAuth({
      store: createPgAuthStore(pool),
      keys: createJwtKeys([generateTestKey("test")]),
    });
    const handleAdmin = createAdminRoutes({ authService, pool });
    const handleDevice = createDeviceRoutes({ pool, ce });
    server = createServer(async (request, response) => {
      if (await handleAuthRoute(request, response)) return;
      if (await handleDevice(request, response)) return;
      if (await handleAdmin(request, response)) return;
      response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
    token = (await call("POST", "/api/v1/auth/login", {
      email: `revoke-admin-${tag}@example.com`, password: PASSWORD, client: "dashboard",
    })).body.accessToken;
  });

  after(async () => {
    await pool.query("DELETE FROM access_grants WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM door_devices WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM doors WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM admin_audit_events WHERE actor_user_id = $1", [adminId]);
    await pool.query("DELETE FROM refresh_tokens WHERE user_id = $1", [adminId]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[adminId, memberId]]);
    server.close();
    await pool.end();
  });

  test("after DELETE /permissions the next sync has a higher version and the user's bleId", async () => {
    const granted = await call("POST", "/api/v1/permissions", { userId: memberId, doorId });
    assert.equal(granted.status, 201);
    const beforeRevoke = await doorSync();
    assert.deepEqual(beforeRevoke.userIds, [], "the user may enter before the revoke");

    assert.equal((await call("DELETE", `/api/v1/permissions/${granted.body.id}`)).status, 204);

    const afterRevoke = await doorSync();
    assert.ok(afterRevoke.version > beforeRevoke.version, "the door sees a new list version");
    assert.deepEqual(afterRevoke.userIds, [memberBle], "the door refuses this user from now on");
  });
});
