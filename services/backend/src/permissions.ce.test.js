// Scheduled permissions end to end against the REAL CE security service (review of PR #36):
// the admin creates and edits permissions through the API, then the backend's view of the database is sent to
// CE's checkAccess() exactly as contracts/api/ce-security-internal.md describes, and CE's policy engine must
// read the stored schedule_rule (no "malformed schedule", no conversion in between).
// Needs PostgreSQL (TEST_DATABASE_URL) and the CE service in development mode:
//   cd services/security; $env:CE_DEV_MODE="1"; python -m uvicorn ce_security.api.app:app --port 8100
//   $env:CE_TEST_URL="http://localhost:8100"; npm test
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { createAdminRoutes } from "./admin-routes.js";
import { createAuth } from "./auth/index.js";
import { createJwtKeys, generateTestKey } from "./auth/jwt.js";
import { hashPassword } from "./auth/passwords.js";
import { createPgAuthStore } from "./auth/pg-store.js";

const dbUrl = process.env.TEST_DATABASE_URL;
const ceUrl = process.env.CE_TEST_URL;
const CE_TOKEN = process.env.CE_TEST_TOKEN ?? "dev-internal-token";
const PASSWORD = "correct horse battery";

const ceHealth = ceUrl ? await fetch(new URL("/healthz", ceUrl)).then((r) => r.json()).catch(() => null) : null;
const skipReason = !(dbUrl && ceUrl)
  ? "TEST_DATABASE_URL and CE_TEST_URL are not both set"
  : !ceHealth && `CE service at ${ceUrl} is not reachable`;

const hh = (h) => `${String(((h % 24) + 24) % 24).padStart(2, "0")}:00`;
const ALL_DAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];

describe("scheduled permissions against the real CE policy engine", { skip: skipReason }, () => {
  let pool;
  let server;
  let baseUrl;
  let token;
  let doorId;
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const inWindowId = randomUUID();
  const outWindowId = randomUUID();
  const users = [adminId, inWindowId, outWindowId];
  const permissionOf = {};
  // Code that calls CE through src/ce/client.js (for example the door key on POST /doors) uses the same service.
  const savedEnv = { CE_SECURITY_URL: process.env.CE_SECURITY_URL, CE_INTERNAL_TOKEN: process.env.CE_INTERNAL_TOKEN };

  async function call(method, path, body) {
    const response = await fetch(baseUrl + path, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  // The context the backend builds for POST /internal/v1/access/check (ce-security-internal.md, "How the backend
  // fills the context"), read straight from the rows the API wrote.
  async function checkAccess(userId) {
    const user = (await pool.query(
      "SELECT user_id, ble_id, account_status FROM users WHERE user_id = $1", [userId])).rows[0];
    const door = (await pool.query(
      `SELECT d.door_id, d.ble_id, d.door_status, dd.device_id, dd.device_status, dd.policy_version
         FROM doors d JOIN door_devices dd ON dd.door_id = d.door_id AND dd.device_status = 'active'
        WHERE d.door_id = $1`, [doorId])).rows[0];
    const grants = (await pool.query(
      `SELECT grant_id, door_id, access_role, grant_status, valid_from, valid_until, schedule_rule
         FROM access_grants WHERE user_id = $1 AND door_id = $2`, [userId, doorId])).rows;
    const iso = (t) => (t ? new Date(t).toISOString() : null);
    const response = await fetch(new URL("/internal/v1/access/check", ceUrl), {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": CE_TOKEN },
      body: JSON.stringify({
        user_id: userId,
        door_id: doorId,
        device_challenge: randomBytes(16).toString("base64url"),
        context: {
          user: { user_id: user.user_id, ble_id: Number(user.ble_id), account_status: user.account_status, revoked: false },
          door: { door_id: door.door_id, ble_id: Number(door.ble_id), door_status: door.door_status,
            device_id: door.device_id, device_status: door.device_status, policy_version: Number(door.policy_version) },
          grants: grants.map((g) => ({ ...g, valid_from: iso(g.valid_from), valid_until: iso(g.valid_until) })),
          outstanding_credential: null,
        },
      }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }

  before(async () => {
    process.env.CE_SECURITY_URL = ceUrl;
    process.env.CE_INTERNAL_TOKEN = CE_TOKEN;
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: dbUrl });
    const hash = await hashPassword(PASSWORD);
    await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, system_role, password_hash) VALUES
       ($1, $4, $4, 'admin', $7), ($2, $5, $5, 'member', $7), ($3, $6, $6, 'member', $7)`,
      [adminId, inWindowId, outWindowId, `sc-a-${tag}@example.com`, `sc-i-${tag}@example.com`, `sc-o-${tag}@example.com`, hash],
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
    const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `sc-a-${tag}@example.com`, password: PASSWORD, client: "dashboard" }),
    }).then((r) => r.json());
    token = login.accessToken;
    const deviceId = `ACD-${String((Number.parseInt(tag, 16) % 8000) + 1000).padStart(4, "0")}`;
    const door = await call("POST", "/api/v1/doors", { name: `Schedule door ${tag}`, deviceId });
    assert.equal(door.status, 201, JSON.stringify(door.body));
    doorId = door.body.id;
  });

  after(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (!pool) return;
    await pool.query("DELETE FROM access_grants WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM door_devices WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM doors WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM admin_audit_events WHERE actor_user_id = $1", [adminId]);
    await pool.query("DELETE FROM refresh_tokens WHERE user_id = ANY($1)", [users]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [users]);
    server?.close();
    await pool.end();
  });

  test("a schedule created through the API is stored as sent and CE grants inside the window", async () => {
    const h = new Date().getUTCHours();
    // Every day, from the hour before now to two hours after (an overnight window near midnight).
    const schedule = { days: ALL_DAYS, startTime: hh(h - 1), endTime: hh(h + 2), timezone: "UTC" };
    const res = await call("POST", "/api/v1/permissions", { userId: inWindowId, doorId, schedule });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const { rows } = await pool.query("SELECT schedule_rule FROM access_grants WHERE grant_id = $1", [res.body.id]);
    assert.deepEqual(rows[0].schedule_rule, schedule);
    const decision = await checkAccess(inWindowId);
    assert.deepEqual([decision.decision, decision.reason_code], ["GRANTED", "OK"], JSON.stringify(decision));
    assert.equal(decision.matched_grant_id, res.body.id);
  });

  test("outside the window CE says OUTSIDE_SCHEDULE, not NO_PERMISSION (malformed schedule)", async () => {
    const h = new Date().getUTCHours();
    const schedule = { days: ALL_DAYS, startTime: hh(h + 12), endTime: `${hh(h + 12).slice(0, 2)}:01`, timezone: "UTC" };
    const res = await call("POST", "/api/v1/permissions", { userId: outWindowId, doorId, schedule });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    permissionOf.out = res.body.id;
    const decision = await checkAccess(outWindowId);
    assert.deepEqual([decision.decision, decision.reason_code], ["DENIED", "OUTSIDE_SCHEDULE"], JSON.stringify(decision));
  });

  test("a schedule without timezone uses CE's Europe/Istanbul default", async () => {
    // Istanbul is UTC+3 all year: the current Istanbul hour, every day.
    const local = new Date().getUTCHours() + 3;
    const res = await call("PATCH", `/api/v1/permissions/${permissionOf.out}`, {
      schedule: { days: ALL_DAYS, startTime: hh(local), endTime: hh(local + 1) },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.schedule.timezone, "Europe/Istanbul");
    const { rows } = await pool.query("SELECT schedule_rule FROM access_grants WHERE grant_id = $1", [permissionOf.out]);
    assert.equal(rows[0].schedule_rule.timezone, undefined, "the default is not written to the database");
    const decision = await checkAccess(outWindowId);
    assert.deepEqual([decision.decision, decision.reason_code], ["GRANTED", "OK"], JSON.stringify(decision));
  });

  test("schedule null through PATCH is stored as {} and CE treats it as 24/7", async () => {
    const h = new Date().getUTCHours();
    await call("PATCH", `/api/v1/permissions/${permissionOf.out}`, {
      schedule: { days: ALL_DAYS, startTime: hh(h + 12), endTime: hh(h + 13), timezone: "UTC" },
    });
    assert.equal((await checkAccess(outWindowId)).reason_code, "OUTSIDE_SCHEDULE");
    const res = await call("PATCH", `/api/v1/permissions/${permissionOf.out}`, { schedule: null });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const { rows } = await pool.query("SELECT schedule_rule FROM access_grants WHERE grant_id = $1", [permissionOf.out]);
    assert.deepEqual(rows[0].schedule_rule, {});
    assert.deepEqual((await checkAccess(outWindowId)).decision, "GRANTED");
  });
});
