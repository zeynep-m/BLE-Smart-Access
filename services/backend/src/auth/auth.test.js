import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { createAuth } from "./index.js";
import { createJwtKeys, generateTestKey } from "./jwt.js";
import { createMemoryAuthStore } from "./memory-store.js";
import { requireAuth, requireDashboardAdmin } from "./middleware.js";
import { hashPassword, verifyPassword } from "./passwords.js";

const ADMIN_ID = "6f1d0c2e-8a3b-4c1e-9d7a-2b5e4f6a8c01";
const MEMBER_ID = "7a2e1d3f-9b4c-4d2f-8e6b-3c6f5a7b9d02";
const PASSWORD = "correct horse battery";

const keys = createJwtKeys([generateTestKey("test-a")]);
let store;
let server;
let baseUrl;
let passwordHash;

async function call(method, path, { body, token, cookie } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (cookie) headers.cookie = cookie;
  const response = await fetch(baseUrl + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

const login = (email, client) => call("POST", "/api/v1/auth/login", { body: { email, password: PASSWORD, client } });

before(async () => {
  passwordHash = await hashPassword(PASSWORD);
  const { handleAuthRoute, authService } = createAuth({
    store: {
      // Delegate so each test can swap in a fresh store.
      ...Object.fromEntries(
        ["findUserByEmail", "findUserById", "recordLogin", "insertRefreshToken", "findRefreshToken",
          "markRefreshTokenUsed", "revokeSession"].map((name) => [name, (...args) => store[name](...args)]),
      ),
    },
    keys,
  });
  server = createServer(async (request, response) => {
    if (await handleAuthRoute(request, response)) return;
    if (request.url === "/api/v1/admin-only") {
      try {
        const auth = await requireAuth(request, authService);
        requireDashboardAdmin(auth);
        response.writeHead(200).end("{}");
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

beforeEach(() => {
  store = createMemoryAuthStore();
  store.addUser({ id: ADMIN_ID, email: "Admin@Example.com", displayName: "Ada Admin", role: "admin",
    passwordHash: passwordHash, bleId: 1 });
  store.addUser({ id: MEMBER_ID, email: "member@example.com", displayName: "Mel Member", role: "member",
    passwordHash: passwordHash, bleId: 2 });
});

describe("passwords", () => {
  test("hash verifies only the right password", async () => {
    const hash = await hashPassword("s3cret-password");
    assert.match(hash, /^scrypt\$/);
    assert.equal(await verifyPassword("s3cret-password", hash), true);
    assert.equal(await verifyPassword("wrong-password", hash), false);
  });
});

describe("POST /auth/login", () => {
  test("returns a TokenResponse with a valid RS256 access token", async () => {
    const { status, body } = await login("member@example.com");
    assert.equal(status, 200);
    assert.equal(body.tokenType, "Bearer");
    assert.equal(body.expiresIn, 900);
    assert.equal(typeof body.refreshToken, "string");
    assert.deepEqual(
      { id: body.user.id, role: body.user.role, fullName: body.user.fullName, bleId: body.user.bleId },
      { id: MEMBER_ID, role: "user", fullName: "Mel Member", bleId: 2 },
    );
    const claims = keys.verify(body.accessToken);
    assert.equal(claims.sub, MEMBER_ID);
    assert.equal(claims.role, "user");
    assert.equal(claims.client, "mobile");
    assert.equal(claims.exp - claims.iat, 900);
    assert.equal(JSON.parse(Buffer.from(body.accessToken.split(".")[0], "base64url")).kid, "test-a");
    assert.equal(claims.email, undefined, "no personal data in the token");
  });

  test("email is case-insensitive", async () => {
    assert.equal((await login("  ADMIN@example.com ")).status, 200);
  });

  test("wrong password and unknown email give the same 401", async () => {
    const wrong = await call("POST", "/api/v1/auth/login", { body: { email: "member@example.com", password: "nope-nope-nope" } });
    const unknown = await call("POST", "/api/v1/auth/login", { body: { email: "ghost@example.com", password: PASSWORD } });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.equal(wrong.body.error.code, "INVALID_CREDENTIALS");
    assert.equal(unknown.body.error.code, "INVALID_CREDENTIALS");
    assert.ok(wrong.body.error.requestId);
  });

  test("disabled user cannot log in", async () => {
    store.users.get(MEMBER_ID).status = "disabled";
    assert.equal((await login("member@example.com")).status, 401);
  });

  test("bad body gives 400 VALIDATION_FAILED with details", async () => {
    const { status, body } = await call("POST", "/api/v1/auth/login", { body: { email: "x", password: "short" } });
    assert.equal(status, 400);
    assert.equal(body.error.code, "VALIDATION_FAILED");
    assert.deepEqual(body.error.details.map((d) => d.field), ["email", "password"]);
  });

  test("dashboard login: admin gets a cookie, member gets 403", async () => {
    const admin = await login("admin@example.com", "dashboard");
    assert.equal(admin.status, 200);
    assert.match(admin.headers.get("set-cookie"), /refresh_token=.+; HttpOnly; Secure; SameSite=Strict; Path=\/api\/v1\/auth/);
    assert.equal(Object.hasOwn(admin.body, "refreshToken"), false);
    assert.equal(keys.verify(admin.body.accessToken).client, "dashboard");
    const member = await login("member@example.com", "dashboard");
    assert.equal(member.status, 403);
    assert.equal(member.body.error.code, "FORBIDDEN");
  });

  test("5 failed logins give 429 with Retry-After", async () => {
    for (let i = 0; i < 5; i++) {
      await call("POST", "/api/v1/auth/login", { body: { email: "rate@example.com", password: "wrong-password" } });
    }
    const blocked = await call("POST", "/api/v1/auth/login", { body: { email: "rate@example.com", password: "wrong-password" } });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, "RATE_LIMITED");
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  });
});

describe("POST /auth/refresh", () => {
  test("rotates the refresh token and keeps the session", async () => {
    const first = (await login("member@example.com")).body;
    const second = await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: first.refreshToken } });
    assert.equal(second.status, 200);
    assert.notEqual(second.body.refreshToken, first.refreshToken);
    assert.equal(Object.hasOwn(second.body, "client"), false);
    assert.equal(second.headers.get("set-cookie"), null);
    assert.equal(keys.verify(second.body.accessToken).sid, keys.verify(first.accessToken).sid);
  });

  test("reusing a refresh token revokes the whole session", async () => {
    const first = (await login("member@example.com")).body;
    const second = (await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: first.refreshToken } })).body;
    const reuse = await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: first.refreshToken } });
    assert.equal(reuse.status, 401);
    assert.equal(reuse.body.error.code, "TOKEN_INVALID");
    const afterReuse = await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: second.refreshToken } });
    assert.equal(afterReuse.status, 401, "the newer token of the same session is dead too");
  });

  test("dashboard refresh works from the cookie", async () => {
    const loginResponse = await login("admin@example.com", "dashboard");
    const cookie = loginResponse.headers.get("set-cookie").split(";")[0];
    const refreshed = await call("POST", "/api/v1/auth/refresh", { cookie });
    assert.equal(refreshed.status, 200);
    assert.match(refreshed.headers.get("set-cookie"), /^refresh_token=.+; HttpOnly; Secure; SameSite=Strict; Path=\/api\/v1\/auth/);
    assert.notEqual(refreshed.headers.get("set-cookie").split(";")[0], cookie);
    assert.equal(Object.hasOwn(refreshed.body, "refreshToken"), false);
    assert.equal(Object.hasOwn(refreshed.body, "client"), false);
    assert.equal(keys.verify(refreshed.body.accessToken).client, "dashboard");
  });

  test("dashboard refresh sent in the body still returns its token only in a cookie", async () => {
    const loginResponse = await login("admin@example.com", "dashboard");
    const token = loginResponse.headers.get("set-cookie").split(";")[0].slice("refresh_token=".length);
    const refreshed = await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: token } });
    assert.equal(refreshed.status, 200);
    assert.equal(Object.hasOwn(refreshed.body, "refreshToken"), false);
    assert.match(refreshed.headers.get("set-cookie"), /^refresh_token=.+; HttpOnly; Secure; SameSite=Strict; Path=\/api\/v1\/auth/);
    assert.equal(keys.verify(refreshed.body.accessToken).client, "dashboard");
  });

  test("a mobile refresh token sent in a cookie still returns the mobile response", async () => {
    const first = (await login("member@example.com")).body;
    const refreshed = await call("POST", "/api/v1/auth/refresh", { cookie: `refresh_token=${first.refreshToken}` });
    assert.equal(refreshed.status, 200);
    assert.notEqual(refreshed.body.refreshToken, first.refreshToken);
    assert.match(refreshed.headers.get("set-cookie"), /^refresh_token=/);
  });

  test("unknown token gives 401", async () => {
    assert.equal((await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: "made-up" } })).status, 401);
  });
});

describe("GET /auth/me and token checks", () => {
  test("returns the current user", async () => {
    const { accessToken } = (await login("member@example.com")).body;
    const me = await call("GET", "/api/v1/auth/me", { token: accessToken });
    assert.equal(me.status, 200);
    assert.equal(me.body.email, "member@example.com");
    assert.ok(me.body.lastLoginAt);
  });

  test("missing, tampered and foreign-key tokens give 401 TOKEN_INVALID", async () => {
    const { accessToken } = (await login("member@example.com")).body;
    const [h, p, s] = accessToken.split(".");
    const payload = JSON.parse(Buffer.from(p, "base64url"));
    const tampered = `${h}.${Buffer.from(JSON.stringify({ ...payload, role: "admin" })).toString("base64url")}.${s}`;
    const otherKeys = createJwtKeys([generateTestKey("test-a")]);
    const foreign = otherKeys.sign(payload);
    for (const token of [undefined, tampered, foreign, "abc"]) {
      const res = await call("GET", "/api/v1/auth/me", { token });
      assert.equal(res.status, 401);
      assert.equal(res.body.error.code, "TOKEN_INVALID");
      assert.match(res.headers.get("www-authenticate"), /invalid_token/);
    }
  });

  test("alg none is rejected", async () => {
    const { accessToken } = (await login("member@example.com")).body;
    const payload = accessToken.split(".")[1];
    const none = `${Buffer.from(JSON.stringify({ alg: "none", kid: "test-a" })).toString("base64url")}.${payload}.`;
    assert.equal((await call("GET", "/api/v1/auth/me", { token: none })).status, 401);
  });

  test("expired token gives TOKEN_EXPIRED", async () => {
    const expired = keys.sign({ iss: "bleaccess-backend", aud: "bleaccess-api", sub: MEMBER_ID, role: "user",
      sid: "s", ver: 1, client: "mobile", iat: 1, nbf: 1, exp: 100 });
    const res = await call("GET", "/api/v1/auth/me", { token: expired });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, "TOKEN_EXPIRED");
  });

  test("bumping token_version kills old tokens", async () => {
    const { accessToken } = (await login("member@example.com")).body;
    store.users.get(MEMBER_ID).tokenVersion = 2;
    assert.equal((await call("GET", "/api/v1/auth/me", { token: accessToken })).status, 401);
  });

  test("dashboard admin guard", async () => {
    const mobileAdmin = (await login("admin@example.com", "mobile")).body.accessToken;
    const dashAdmin = (await login("admin@example.com", "dashboard")).body.accessToken;
    assert.equal((await call("GET", "/api/v1/admin-only", { token: mobileAdmin })).status, 403);
    assert.equal((await call("GET", "/api/v1/admin-only", { token: dashAdmin })).status, 200);
  });

  test("JWKS lists the public key", async () => {
    const { status, body } = await call("GET", "/.well-known/jwks.json");
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body.keys[0]).sort(), ["alg", "e", "kid", "kty", "n", "use"]);
    assert.equal(body.keys[0].kid, "test-a");
  });
});

describe("POST /auth/logout", () => {
  test("revokes the session's refresh tokens", async () => {
    const { accessToken, refreshToken } = (await login("member@example.com")).body;
    assert.equal((await call("POST", "/api/v1/auth/logout", { token: accessToken })).status, 204);
    assert.equal((await call("POST", "/api/v1/auth/refresh", { body: { refreshToken } })).status, 401);
  });

  test("needs a token", async () => {
    assert.equal((await call("POST", "/api/v1/auth/logout")).status, 401);
  });
});
