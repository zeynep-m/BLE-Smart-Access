// POST /api/v1/assistant/query against a stand-in for the CE assistant service (same endpoint, header and
// body as described by CE: POST /internal/v1/assistant/ask, X-Internal-Token, { question, conversationId, user }).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { createAuth } from "../auth/index.js";
import { createJwtKeys, generateTestKey } from "../auth/jwt.js";
import { createMemoryAuthStore } from "../auth/memory-store.js";
import { hashPassword } from "../auth/passwords.js";
import { createAssistantClient, createAssistantRoutes, createRateLimiter } from "./assistant.js";

const PASSWORD = "correct horse battery";
const TOKEN = "dev-internal-token";
const ADMIN_ID = randomUUID();
const MEMBER_ID = randomUUID();
const quiet = { error: () => {} };

let backendUrl;
let assistantUrl;
let backend;
let assistant;
let reply; // (request body) => [status, body] for the stand-in assistant
let received;
let adminToken;
let mobileAdminToken;
let memberToken;
let setRoutes; // swaps the assistant client or limiter for one test

const listen = (server) => new Promise((resolve) => server.listen(0, () => resolve(`http://localhost:${server.address().port}`)));

async function ask(body, token = adminToken) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${backendUrl}/api/v1/assistant/query`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  assistant = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    received.push({ path: request.url, token: request.headers["x-internal-token"], body: JSON.parse(text) });
    if (request.headers["x-internal-token"] !== TOKEN) return response.writeHead(401).end('{"detail":"bad token"}');
    const [status, body] = await reply(JSON.parse(text));
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  assistantUrl = await listen(assistant);

  const store = createMemoryAuthStore();
  const passwordHash = await hashPassword(PASSWORD);
  store.addUser({ id: ADMIN_ID, email: "admin@example.com", role: "admin", passwordHash });
  store.addUser({ id: MEMBER_ID, email: "member@example.com", role: "member", passwordHash });
  const { authService, handleAuthRoute } = createAuth({ store, keys: createJwtKeys([generateTestKey("asst")]) });
  let routes = null;
  backend = createServer(async (request, response) => {
    if (await handleAuthRoute(request, response)) return;
    if (await routes(request, response)) return;
    response.writeHead(404).end();
  });
  backendUrl = await listen(backend);
  const route = (options) => createAssistantRoutes({ authService, ...options });
  routes = route({ ask: createAssistantClient({ baseUrl: assistantUrl, token: TOKEN, log: quiet, timeoutMs: 500 }) });
  setRoutes = (options) => {
    routes = route(options);
  };
  const login = async (email, client) => (await (await fetch(`${backendUrl}/api/v1/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD, client }),
  })).json()).accessToken;
  adminToken = await login("admin@example.com", "dashboard");
  mobileAdminToken = await login("admin@example.com", "mobile");
  memberToken = await login("member@example.com", "mobile");
});

after(() => {
  backend.close();
  assistant.close();
});

beforeEach(() => {
  received = [];
  reply = (body) => [200, {
    answer: "Door A had the most attempts.",
    conversationId: body.conversationId ?? randomUUID(),
    functionsUsed: ["busiest_doors"],
    data: [{ door_id: "d1", attempts: 42 }],
    grounded: true,
    internal_debug: "dropped",
  }];
  setRoutes({ ask: createAssistantClient({ baseUrl: assistantUrl, token: TOKEN, log: quiet, timeoutMs: 500 }) });
});

describe("POST /assistant/query", () => {
  test("dashboard admin only", async () => {
    assert.equal((await ask({ question: "hi" }, null)).status, 401);
    assert.equal((await ask({ question: "hi" }, memberToken)).status, 403);
    assert.equal((await ask({ question: "hi" }, mobileAdminToken)).status, 403);
    assert.equal(received.length, 0, "nothing reached the assistant");
  });

  test("forwards the question with the admin's identity and returns the contract fields", async () => {
    const conversationId = randomUUID();
    const res = await ask({ question: "  Which doors are busiest?  ", conversationId });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      answer: "Door A had the most attempts.", conversationId, functionsUsed: ["busiest_doors"],
      data: [{ door_id: "d1", attempts: 42 }], grounded: true,
    });
    assert.deepEqual(received, [{
      path: "/internal/v1/assistant/ask", token: TOKEN,
      body: { question: "Which doors are busiest?", conversationId, user: { id: ADMIN_ID, role: "admin" } },
    }]);
    const fresh = await ask({ question: "And today?" });
    assert.equal(received[1].body.conversationId, undefined, "no conversationId is sent when the dashboard has none");
    assert.match(fresh.body.conversationId, /^[0-9a-f-]{36}$/);
  });

  test("bad questions give 400 and never reach the assistant", async () => {
    for (const body of [{}, { question: "   " }, { question: "x".repeat(1001) }, { question: "ok", conversationId: "1" }, { question: "ok", extra: 1 }]) {
      assert.equal((await ask(body)).status, 400, JSON.stringify(body).slice(0, 40));
    }
    assert.equal(received.length, 0);
  });

  test("assistant problems become 503 'try again later'", async () => {
    for (const [status, body] of [
      [503, { detail: "Gemini unavailable" }],
      [422, { detail: "bad role" }],
      [200, { answer: 5 }],
      [200, { answer: "ok", conversationId: randomUUID(), data: { doors: [] } }],
      // grounded is optional, but a value that is not a boolean is malformed (review of #55)
      [200, { answer: "ok", conversationId: randomUUID(), grounded: "yes" }],
      [200, { answer: "ok", conversationId: randomUUID(), grounded: 1 }],
      [200, { answer: "ok", conversationId: randomUUID(), grounded: null }],
    ]) {
      reply = () => [status, body];
      const res = await ask({ question: "q" });
      assert.equal(res.status, 503, `${status} ${JSON.stringify(body)}`);
      assert.equal(res.body.error.code, "SERVICE_UNAVAILABLE");
    }
    // wrong internal token, missing configuration, unreachable service, timeout
    for (const options of [
      { baseUrl: assistantUrl, token: "wrong" },
      { baseUrl: undefined, token: TOKEN },
      { baseUrl: "http://localhost:1", token: TOKEN },
    ]) {
      setRoutes({ ask: createAssistantClient({ ...options, log: quiet, timeoutMs: 500 }) });
      assert.equal((await ask({ question: "q" })).status, 503, JSON.stringify(options));
    }
    setRoutes({ ask: createAssistantClient({ baseUrl: assistantUrl, token: TOKEN, log: quiet, timeoutMs: 100 }) });
    reply = () => new Promise((resolve) => setTimeout(() => resolve([200, {}]), 400));
    assert.equal((await ask({ question: "slow" })).status, 503);
  });

  test("10 questions per minute per admin, then 429", async () => {
    setRoutes({
      ask: createAssistantClient({ baseUrl: assistantUrl, token: TOKEN, log: quiet }),
      limit: createRateLimiter({ max: 2, windowMs: 60_000 }, "Too many assistant questions"),
    });
    assert.equal((await ask({ question: "1" })).status, 200);
    assert.equal((await ask({ question: "2" })).status, 200);
    const third = await ask({ question: "3" });
    assert.equal(third.status, 429);
    assert.equal(received.length, 2);
  });
});
