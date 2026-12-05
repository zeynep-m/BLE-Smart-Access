import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { createAuth } from "../auth/index.js";
import { createJwtKeys, generateTestKey } from "../auth/jwt.js";
import { createMemoryAuthStore } from "../auth/memory-store.js";
import { hashPassword } from "../auth/passwords.js";
import { createMemoryUserStore } from "./memory-store.js";
import { createUserRoutes } from "./routes.js";
import { createUserService } from "./service.js";

const ADMIN_ID = "6f1d0c2e-8a3b-4c1e-9d7a-2b5e4f6a8c01";
const MEMBER_ID = "7a2e1d3f-9b4c-4d2f-8e6b-3c6f5a7b9d02";
const PASSWORD = "correct horse battery";

let authStore;
let userStore;
let server;
let baseUrl;
let passwordHash;

const forward = (getStore, names) =>
  Object.fromEntries(names.map((name) => [name, (...args) => getStore()[name](...args)]));

async function call(method, path, { body, token } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(baseUrl + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

async function login(email, client = "dashboard", password = PASSWORD) {
  const { body } = await call("POST", "/api/v1/auth/login", { body: { email, password, client } });
  return body.accessToken;
}

before(async () => {
  passwordHash = await hashPassword(PASSWORD);
  const keys = createJwtKeys([generateTestKey("test")]);
  const { authService, handleAuthRoute } = createAuth({
    store: forward(() => authStore, ["findUserByEmail", "findUserById", "recordLogin", "insertRefreshToken",
      "findRefreshToken", "markRefreshTokenUsed", "revokeSession"]),
    keys,
  });
  const userService = createUserService({
    store: forward(() => userStore, ["findUserById", "listUsers", "createUser", "updateUser"]),
  });
  const handleUserRoute = createUserRoutes({ authService, userService });
  server = createServer(async (request, response) => {
    if (await handleAuthRoute(request, response)) return;
    if (await handleUserRoute(request, response)) return;
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, resolve));
  baseUrl = `http://localhost:${server.address().port}`;
});

after(() => server.close());

beforeEach(() => {
  authStore = createMemoryAuthStore();
  userStore = createMemoryUserStore(authStore);
  authStore.addUser({ id: ADMIN_ID, email: "admin@example.com", displayName: "Ada Admin", role: "admin",
    passwordHash, createdAt: new Date("2026-11-01T10:00:00Z"), bleId: 1 });
  authStore.addUser({ id: MEMBER_ID, email: "member@example.com", displayName: "Mel Member", role: "member",
    passwordHash, createdAt: new Date("2026-11-02T10:00:00Z"), bleId: 2 });
});

describe("access rules", () => {
  test("no token gives 401, member gives 403, admin from mobile gives 403", async () => {
    assert.equal((await call("GET", "/api/v1/users")).status, 401);
    const member = await login("member@example.com", "mobile");
    assert.equal((await call("GET", "/api/v1/users", { token: member })).status, 403);
    const mobileAdmin = await login("admin@example.com", "mobile");
    assert.equal((await call("GET", "/api/v1/users", { token: mobileAdmin })).status, 403);
  });
});

describe("GET /users", () => {
  test("lists newest first with API field names", async () => {
    const token = await login("admin@example.com");
    const { status, body } = await call("GET", "/api/v1/users", { token });
    assert.equal(status, 200);
    assert.deepEqual(body.data.map((user) => user.email), ["member@example.com", "admin@example.com"]);
    assert.deepEqual(
      { role: body.data[0].role, fullName: body.data[0].fullName, status: body.data[0].status },
      { role: "user", fullName: "Mel Member", status: "active" },
    );
    assert.equal(body.data[0].passwordHash, undefined, "never returns the password hash");
    assert.deepEqual(body.page, { limit: 50, nextCursor: null });
  });

  test("pages with limit and cursor", async () => {
    const token = await login("admin@example.com");
    const first = await call("GET", "/api/v1/users?limit=1", { token });
    assert.equal(first.body.data.length, 1);
    assert.ok(first.body.page.nextCursor);
    const second = await call("GET", `/api/v1/users?limit=1&cursor=${first.body.page.nextCursor}`, { token });
    assert.deepEqual(second.body.data.map((user) => user.id), [ADMIN_ID]);
    assert.equal(second.body.page.nextCursor, null);
  });

  test("filters by q, role and status", async () => {
    const token = await login("admin@example.com");
    assert.deepEqual((await call("GET", "/api/v1/users?q=mel", { token })).body.data.map((u) => u.id), [MEMBER_ID]);
    assert.deepEqual((await call("GET", "/api/v1/users?role=admin", { token })).body.data.map((u) => u.id), [ADMIN_ID]);
    assert.equal((await call("GET", "/api/v1/users?status=disabled", { token })).body.data.length, 0);
  });

  test("bad query gives 400", async () => {
    const token = await login("admin@example.com");
    for (const query of ["limit=0", "limit=500", "role=owner", "status=gone", "cursor=nonsense"]) {
      const res = await call("GET", `/api/v1/users?${query}`, { token });
      assert.equal(res.status, 400, query);
      assert.equal(res.body.error.code, "VALIDATION_FAILED");
    }
  });
});

describe("POST /users", () => {
  test("creates a user who can then log in", async () => {
    const token = await login("admin@example.com");
    const res = await call("POST", "/api/v1/users", {
      token,
      body: { email: "New.Person@example.com", fullName: "  New Person ", role: "user", initialPassword: "first-password" },
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("location"), `/api/v1/users/${res.body.id}`);
    assert.deepEqual(
      { email: res.body.email, fullName: res.body.fullName, role: res.body.role, status: res.body.status },
      { email: "New.Person@example.com", fullName: "New Person", role: "user", status: "active" },
    );
    assert.ok(await login("new.person@example.com", "mobile", "first-password"));
    assert.equal(userStore.audit.at(-1).action, "user.create");
    assert.equal(userStore.audit.at(-1).actorUserId, ADMIN_ID);
  });

  test("duplicate email gives 409", async () => {
    const token = await login("admin@example.com");
    const res = await call("POST", "/api/v1/users", {
      token,
      body: { email: "MEMBER@example.com", fullName: "Copy", role: "user", initialPassword: "first-password" },
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "CONFLICT");
  });

  test("invalid body gives 400 with every bad field", async () => {
    const token = await login("admin@example.com");
    const res = await call("POST", "/api/v1/users", {
      token,
      body: { email: "nope", fullName: "", role: "owner", initialPassword: "short", extra: 1 },
    });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body.error.details.map((d) => d.field).sort(), ["email", "extra", "fullName", "initialPassword", "role"]);
  });
});

describe("GET, PATCH, DELETE /users/{id}", () => {
  test("get one user, unknown id gives 404", async () => {
    const token = await login("admin@example.com");
    assert.equal((await call("GET", `/api/v1/users/${MEMBER_ID}`, { token })).body.email, "member@example.com");
    assert.equal((await call("GET", "/api/v1/users/0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b", { token })).status, 404);
    assert.equal((await call("GET", "/api/v1/users/not-a-uuid", { token })).status, 404);
  });

  test("renaming keeps the user's sessions", async () => {
    const memberToken = await login("member@example.com", "mobile");
    const token = await login("admin@example.com");
    const res = await call("PATCH", `/api/v1/users/${MEMBER_ID}`, { token, body: { fullName: "Mel M." } });
    assert.equal(res.status, 200);
    assert.equal(res.body.fullName, "Mel M.");
    assert.equal((await call("GET", "/api/v1/auth/me", { token: memberToken })).status, 200);
  });

  test("a concurrent demotion and deactivation are not undone by a name-only update", async () => {
    const row = authStore.users.get(MEMBER_ID);
    row.role = "admin";
    const service = createUserService({
      store: {
        ...userStore,
        async updateUser(id, changes, options) {
          row.role = "member";
          row.status = "disabled";
          return userStore.updateUser(id, changes, options);
        },
      },
    });
    const updated = await service.update(MEMBER_ID, { fullName: "Mel M." }, { id: ADMIN_ID });
    assert.equal(updated.fullName, "Mel M.");
    assert.equal(updated.role, "user");
    assert.equal(updated.status, "disabled");
  });

  test("role change ends the user's old tokens", async () => {
    const memberToken = await login("member@example.com", "mobile");
    const token = await login("admin@example.com");
    const res = await call("PATCH", `/api/v1/users/${MEMBER_ID}`, { token, body: { role: "admin" } });
    assert.equal(res.body.role, "admin");
    assert.equal((await call("GET", "/api/v1/auth/me", { token: memberToken })).status, 401);
  });

  test("DELETE disables the user, kills tokens and blocks login", async () => {
    const memberToken = await login("member@example.com", "mobile");
    const token = await login("admin@example.com");
    assert.equal((await call("DELETE", `/api/v1/users/${MEMBER_ID}`, { token })).status, 204);
    assert.equal((await call("GET", `/api/v1/users/${MEMBER_ID}`, { token })).body.status, "disabled");
    assert.equal((await call("GET", "/api/v1/auth/me", { token: memberToken })).status, 401);
    const relogin = await call("POST", "/api/v1/auth/login", { body: { email: "member@example.com", password: PASSWORD } });
    assert.equal(relogin.status, 401);
    assert.equal((await call("DELETE", `/api/v1/users/${MEMBER_ID}`, { token })).status, 204, "repeat is harmless");
  });

  test("admin cannot disable or demote themselves", async () => {
    const token = await login("admin@example.com");
    assert.equal((await call("DELETE", `/api/v1/users/${ADMIN_ID}`, { token })).status, 409);
    assert.equal((await call("PATCH", `/api/v1/users/${ADMIN_ID}`, { token, body: { role: "user" } })).status, 409);
    assert.equal((await call("PATCH", `/api/v1/users/${ADMIN_ID}`, { token, body: { fullName: "Ada" } })).status, 200);
  });

  test("empty or unknown PATCH body gives 400", async () => {
    const token = await login("admin@example.com");
    assert.equal((await call("PATCH", `/api/v1/users/${MEMBER_ID}`, { token, body: {} })).status, 400);
    assert.equal((await call("PATCH", `/api/v1/users/${MEMBER_ID}`, { token, body: { email: "x@y.z" } })).status, 400);
  });
});
