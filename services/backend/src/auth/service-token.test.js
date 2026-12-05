// SW-T33: POST /api/v1/auth/service-token and service-token checks.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { createAdminRouter } from "../lib/admin-router.js";
import { createAuth } from "./index.js";
import { createJwtKeys, generateTestKey } from "./jwt.js";
import { createMemoryAuthStore } from "./memory-store.js";
import { requireService } from "./middleware.js";
import { hashPassword } from "./passwords.js";
import { createMemoryServiceClientStore, createPgServiceClientStore, SERVICE_AUDIENCE } from "./service-clients.js";

const SECRET = "ce-risk-secret-for-tests-0123456789";
const ADMIN_ID = "6f1d0c2e-8a3b-4c1e-9d7a-2b5e4f6a8c01";
const keys = createJwtKeys([generateTestKey("svc")]);
let secretHash;
let clock;
let users;
let services;
let server;
let baseUrl;
let seen;
let tokens;

async function call(method, path, { body, token } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
const getToken = (clientId = "ce-risk", clientSecret = SECRET) =>
  call("POST", "/api/v1/auth/service-token", { body: { clientId, clientSecret } });

before(async () => {
  secretHash = await hashPassword(SECRET);
  const delegate = (target, names) => Object.fromEntries(names.map((n) => [n, (...a) => target()[n](...a)]));
  const { authService, serviceTokens, handleAuthRoute } = createAuth({
    store: delegate(() => users, ["findUserByEmail", "findUserById", "recordLogin", "insertRefreshToken",
      "findRefreshToken", "markRefreshTokenUsed", "revokeSession"]),
    serviceStore: delegate(() => services, ["findServiceClient", "recordServiceToken"]),
    keys,
    now: () => clock,
  });
  tokens = serviceTokens;
  const logs = createAdminRouter({
    authService, serviceTokens, readScope: "logs:read", base: "/api/v1/access-logs", isId: () => true,
    handlers: {
      list: async ({ actor, service }) => { seen = { actor, service }; return { body: { data: [] } }; },
      create: async () => ({ status: 201, body: {} }),
    },
  });
  server = createServer(async (request, response) => {
    if (await handleAuthRoute(request, response)) return;
    if (await logs(request, response)) return;
    if (request.url === "/risk-write") {
      try {
        await requireService(request, serviceTokens, "risk:write");
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(error.status ?? 500).end(JSON.stringify({ error: { code: error.code } }));
      }
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, resolve));
  baseUrl = `http://localhost:${server.address().port}`;
});
after(() => server.close());

let day = 0;
beforeEach(() => {
  // One day apart per test, so failed-secret counts from one test never lock the next.
  clock = new Date(Date.UTC(2026, 10, 26 + day++, 12));
  users = createMemoryAuthStore();
  services = createMemoryServiceClientStore();
  services.add({ clientId: "ce-risk", secretHash });
  services.add({ clientId: "ce-assistant", secretHash });
  seen = undefined;
});

describe("POST /auth/service-token", () => {
  test("right secret: 5-minute RS256 token with role service and the client's scopes", async () => {
    const res = await getToken();
    assert.equal(res.status, 200);
    assert.deepEqual({ ...res.body, accessToken: "x" }, { accessToken: "x", tokenType: "Bearer", expiresIn: 300, scope: "logs:read risk:write" });
    const claims = keys.verify(res.body.accessToken, { nowSeconds: clock.getTime() / 1000, audience: SERVICE_AUDIENCE });
    assert.equal(claims.sub, "ce-risk");
    assert.equal(claims.role, "service");
    assert.equal(claims.exp - claims.iat, 300);
    assert.ok(services.clients.get("ce-risk").lastTokenAt, "last token time recorded");
    assert.equal((await getToken("ce-assistant")).body.scope, "logs:read");
  });

  test("wrong secret, unknown or disabled client: 401; bad body: 400", async () => {
    assert.equal((await getToken("ce-risk", "wrong")).status, 401);
    assert.equal((await getToken("ce-policy-engine")).status, 401, "no secret set for this client");
    services.clients.get("ce-assistant").status = "disabled";
    assert.equal((await getToken("ce-assistant")).status, 401);
    const bad = await getToken("someone-else");
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.details[0].field, "clientId");
    assert.equal((await call("POST", "/api/v1/auth/service-token", { body: { clientId: "ce-risk" } })).status, 400);
  });

  test("5 wrong secrets from one address lock that address for this client for 15 minutes (429)", async () => {
    for (let i = 0; i < 5; i++) assert.equal((await getToken("ce-risk", `wrong-${i}`)).status, 401);
    const locked = await getToken();
    assert.equal(locked.status, 429);
    assert.equal(locked.body.error.code, "RATE_LIMITED");
    assert.equal((await getToken("ce-assistant")).status, 200, "other clients from the same address are not locked");
    clock = new Date(clock.getTime() + 15 * 60 * 1000 + 1000);
    assert.equal((await getToken()).status, 200, "unlocked after 15 minutes");
  });

  test("failures from another address do not lock out the real service", async () => {
    const attacker = { source: "203.0.113.9" };
    const ce = { source: "10.0.0.5" };
    for (let i = 0; i < 5; i++) {
      await assert.rejects(tokens.issue({ clientId: "ce-risk", clientSecret: `wrong-${i}` }, attacker), { status: 401 });
    }
    await assert.rejects(tokens.issue({ clientId: "ce-risk", clientSecret: SECRET }, attacker), { status: 429 });
    const issued = await tokens.issue({ clientId: "ce-risk", clientSecret: SECRET }, ce);
    assert.equal(issued.scope, "logs:read risk:write");
    // A success from one address does not clear the lock of another.
    await assert.rejects(tokens.issue({ clientId: "ce-risk", clientSecret: SECRET }, attacker), { status: 429 });
  });
});

describe("using a service token", () => {
  test("a service token is not a user token, and a user token is not a service token", async () => {
    const { accessToken } = (await getToken()).body;
    assert.equal((await call("GET", "/api/v1/auth/me", { token: accessToken })).status, 401);
    users.addUser({ id: ADMIN_ID, email: "a@example.com", role: "admin", passwordHash: secretHash });
    const userToken = keys.sign({
      iss: "bleaccess-backend", aud: "bleaccess-api", sub: ADMIN_ID, role: "admin", sid: ADMIN_ID, ver: 1,
      client: "dashboard", jti: "j", iat: clock.getTime() / 1000, nbf: clock.getTime() / 1000, exp: clock.getTime() / 1000 + 900,
    });
    assert.equal((await call("POST", "/risk-write", { token: userToken })).status, 401);
    // A user token that claims aud bleaccess-service is still checked as a service token and fails.
    const forged = keys.sign({ ...JSON.parse(Buffer.from(userToken.split(".")[1], "base64url")), aud: SERVICE_AUDIENCE });
    assert.equal((await call("POST", "/risk-write", { token: forged })).status, 401);
  });

  test("scopes: ce-risk may write risk scores, ce-assistant may not (403)", async () => {
    assert.equal((await call("POST", "/risk-write", { token: (await getToken()).body.accessToken })).status, 204);
    assert.equal((await call("POST", "/risk-write", { token: (await getToken("ce-assistant")).body.accessToken })).status, 403);
  });

  test("GET /access-logs accepts logs:read service tokens; writes stay admin-only", async () => {
    const { accessToken } = (await getToken("ce-assistant")).body;
    const res = await call("GET", "/api/v1/access-logs", { token: accessToken });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, { actor: null, service: { id: "ce-assistant", scopes: ["logs:read"] } });
    assert.equal((await call("POST", "/api/v1/access-logs", { token: accessToken, body: {} })).status, 401);
    assert.equal((await call("GET", "/api/v1/access-logs")).status, 401);
  });

  test("expires after 5 minutes (+30 s leeway)", async () => {
    const { accessToken } = (await getToken()).body;
    clock = new Date(clock.getTime() + 331_000);
    const res = await call("POST", "/risk-write", { token: accessToken });
    assert.equal(res.status, 401);
    assert.equal(JSON.parse(JSON.stringify(res.body)).error.code, "TOKEN_EXPIRED");
  });

  test("replacing the secret or disabling the client kills issued tokens at once", async () => {
    const { accessToken } = (await getToken()).body;
    services.clients.get("ce-risk").secretVersion = 2;
    assert.equal((await call("POST", "/risk-write", { token: accessToken })).status, 401);
    const fresh = (await getToken()).body.accessToken;
    services.clients.get("ce-risk").status = "disabled";
    assert.equal((await call("POST", "/risk-write", { token: fresh })).status, 401);
  });
});

const dbUrl = process.env.TEST_DATABASE_URL;
describe("service_clients on PostgreSQL (migration 0007)", { skip: !dbUrl && "TEST_DATABASE_URL is not set" }, () => {
  // Runs in one transaction that is always rolled back, so a real ce-policy-engine row in the
  // database (if any) is never deleted or changed.
  test("store reads the row, records the token time, and the table rejects unknown clients", async () => {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: dbUrl });
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("DELETE FROM service_clients WHERE client_id = 'ce-policy-engine'");
      await db.query("INSERT INTO service_clients (client_id, secret_hash) VALUES ('ce-policy-engine', $1)", [secretHash]);
      const store = createPgServiceClientStore(db);
      const row = await store.findServiceClient("ce-policy-engine");
      assert.deepEqual({ ...row, secretHash: !!row.secretHash }, { clientId: "ce-policy-engine", secretHash: true, secretVersion: 1, status: "active" });
      await store.recordServiceToken("ce-policy-engine", new Date("2026-11-26T12:00:00Z"));
      const { rows } = await db.query("SELECT last_token_at FROM service_clients WHERE client_id = 'ce-policy-engine'");
      assert.equal(rows[0].last_token_at.toISOString(), "2026-11-26T12:00:00.000Z");
      assert.equal(await store.findServiceClient("ce-risk-unknown"), null);
      await db.query("SAVEPOINT bad_insert");
      await assert.rejects(db.query("INSERT INTO service_clients (client_id, secret_hash) VALUES ('evil', 'x')"), /check/i);
      await db.query("ROLLBACK TO SAVEPOINT bad_insert");
    } finally {
      await db.query("ROLLBACK");
      db.release();
      await pool.end();
    }
  });
});
