// POST /api/v1/assistant/query against the REAL CE assistant service (services/analytics-assistant), review of #55.
// The test starts the service itself (uvicorn, keyword router, development internal token) pointed at a backend
// started here, so the whole loop is real: dashboard admin -> backend proxy -> assistant -> POST
// /auth/service-token (ce-assistant) -> GET /access-logs with that service token -> answer -> dashboard.
// Needs PostgreSQL and Python with the assistant's requirements:
//   $env:TEST_DATABASE_URL="postgres://..."; $env:CE_ASSISTANT_PYTHON="python"; npm test
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { createAdminRoutes } from "../admin-routes.js";
import { createAuth } from "../auth/index.js";
import { createJwtKeys, generateTestKey } from "../auth/jwt.js";
import { hashPassword } from "../auth/passwords.js";
import { createPgAuthStore } from "../auth/pg-store.js";
import { createMemoryServiceClientStore } from "../auth/service-clients.js";
import { createAssistantClient, createAssistantRoutes } from "./assistant.js";

const url = process.env.TEST_DATABASE_URL;
const python = process.env.CE_ASSISTANT_PYTHON;
const skip = (!url && "TEST_DATABASE_URL is not set") || (!python && "CE_ASSISTANT_PYTHON is not set");
const ASSISTANT_DIR = fileURLToPath(new URL("../../../analytics-assistant/", import.meta.url));
const DEV_INTERNAL_TOKEN = "dev-internal-token"; // CE_DEV_MODE=1 in ce_analytics/api.py
const PASSWORD = "correct horse battery";
const SECRET = "assistant-ce-test-secret-0123456789";

const listen = (server) => new Promise((resolve) => server.listen(0, () => resolve(server.address().port)));

describe("assistant proxy with the real CE assistant service", { skip }, () => {
  let pool;
  let backend;
  let backendUrl;
  let service;
  let serviceLog = "";
  let adminToken;
  const seen = []; // backend requests that came from the assistant service
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const memberId = randomUUID();
  const doorId = randomUUID();
  const deviceId = randomUUID();
  const bleId = 3_500_000_000 + (Number.parseInt(tag, 16) % 100_000_000);

  async function ask(body, token = adminToken) {
    const response = await fetch(`${backendUrl}/api/v1/assistant/query`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
    const hash = await hashPassword(PASSWORD);
    await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, display_name, system_role, password_hash) VALUES
       ($1, $3, $3, 'Assistant Admin', 'admin', $5), ($2, $4, $4, 'Assistant Member', 'member', $5)`,
      [adminId, memberId, `asst-admin-${tag}@example.com`, `asst-member-${tag}@example.com`, hash],
    );
    await pool.query("INSERT INTO doors (door_id, display_name, ble_id) VALUES ($1, $2, $3)", [doorId, `Assistant door ${tag}`, bleId]);
    await pool.query(
      `INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version, key_id)
       VALUES ($1, $2, $3, 'active', 1, 'ce-door-key/v2')`,
      [deviceId, doorId, `AST-${tag}`],
    );
    // 2 granted, 1 denied on this door only.
    await pool.query(
      `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, user_id, decision, reason_code,
         occurred_at_device, rssi_dbm, offline_review_required) VALUES
       (gen_random_uuid(), $1, $2, 1, $3, 'granted', 'OK', now() - interval '3 hours', -60, false),
       (gen_random_uuid(), $1, $2, 2, $3, 'denied', 'TOO_FAR', now() - interval '2 hours', -92, false),
       (gen_random_uuid(), $1, $2, 3, $3, 'granted', 'OK', now() - interval '1 hour', -58, false)`,
      [doorId, deviceId, memberId],
    );

    const services = createMemoryServiceClientStore();
    services.add({ clientId: "ce-assistant", secretHash: await hashPassword(SECRET) });
    const { authService, serviceTokens, handleAuthRoute } = createAuth({
      store: createPgAuthStore(pool), serviceStore: services, keys: createJwtKeys([generateTestKey("asst-ce")]),
    });
    const handleAdmin = createAdminRoutes({ authService, serviceTokens, pool });
    let handleAssistant = null;
    backend = createServer(async (request, response) => {
      const fromService = request.url.startsWith("/api/v1/auth/service-token") ||
        (request.url.startsWith("/api/v1/access-logs") && !request.headers.authorization?.includes(adminToken));
      if (fromService) seen.push(`${request.method} ${request.url.split("?")[0]}`);
      if (await handleAuthRoute(request, response)) return;
      if (await handleAssistant(request, response)) return;
      if (await handleAdmin(request, response)) return;
      response.writeHead(404).end();
    });
    backendUrl = `http://localhost:${await listen(backend)}`;

    // The real assistant service, reading logs back from this backend with the ce-assistant client.
    const probe = createServer();
    const port = await listen(probe); // a free port for the service
    await new Promise((resolve) => probe.close(resolve));
    service = spawn(python, ["-m", "uvicorn", "ce_analytics.api:app", "--port", String(port)], {
      cwd: ASSISTANT_DIR,
      env: {
        ...process.env, CE_DEV_MODE: "1", CE_ASSISTANT_ROUTER: "keyword", CE_BACKEND_URL: backendUrl,
        CE_CLIENT_ID: "ce-assistant", CE_CLIENT_SECRET: SECRET, CE_BACKEND_TOKEN: "", CE_INTERNAL_TOKEN: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    service.stdout.on("data", (d) => (serviceLog += d));
    service.stderr.on("data", (d) => (serviceLog += d));
    const assistantUrl = `http://127.0.0.1:${port}`;
    for (const deadline = Date.now() + 30_000; ;) {
      const ok = await fetch(`${assistantUrl}/healthz`).then((r) => r.ok, () => false);
      if (ok) break;
      if (Date.now() > deadline || service.exitCode !== null) throw new Error(`assistant service did not start:\n${serviceLog}`);
      await new Promise((r) => setTimeout(r, 200));
    }
    handleAssistant = createAssistantRoutes({
      authService,
      ask: createAssistantClient({ baseUrl: assistantUrl, token: DEV_INTERNAL_TOKEN, timeoutMs: 20_000 }),
    });

    adminToken = (await (await fetch(`${backendUrl}/api/v1/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `asst-admin-${tag}@example.com`, password: PASSWORD, client: "dashboard" }),
    })).json()).accessToken;
  });

  after(async () => {
    service?.kill();
    backend?.close();
    if (!pool) return;
    await pool.query("DELETE FROM access_events WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM door_devices WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM doors WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM refresh_tokens WHERE user_id = ANY($1)", [[adminId, memberId]]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[adminId, memberId]]);
    await pool.end();
  });

  test("a question goes through the proxy, the service reads the logs with its service token, the answer comes back", async () => {
    // A long window so logs written by other test files at other times cannot move this door's events out of it.
    const res = await ask({ question: `How many attempts at door ${doorId} in the last 100000 hours?` });
    assert.equal(res.status, 200, JSON.stringify(res.body) + serviceLog.slice(-2000));
    assert.deepEqual(res.body.functionsUsed, ["count_events"]);
    assert.equal(res.body.data.length, 1);
    assert.deepEqual([res.body.data[0].door_id, res.body.data[0].granted, res.body.data[0].denied], [doorId, 2, 1]);
    assert.equal(typeof res.body.answer, "string");
    assert.match(res.body.answer, /2/);
    assert.equal(res.body.grounded, true, "the numbers in the answer come from the function result");
    assert.match(res.body.conversationId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.deepEqual(Object.keys(res.body).sort(), ["answer", "conversationId", "data", "functionsUsed", "grounded"]);
    // The service authenticated as ce-assistant and read GET /access-logs with that token.
    assert.ok(seen.includes("POST /api/v1/auth/service-token"), seen.join(", "));
    assert.ok(seen.includes("GET /api/v1/access-logs"), seen.join(", "));
  });

  test("the conversation id is kept, and denial reasons come from the real logs", async () => {
    const conversationId = randomUUID();
    const res = await ask({ question: "Why were requests denied in the last 100000 hours?", conversationId });
    assert.equal(res.status, 200);
    assert.equal(res.body.conversationId, conversationId);
    assert.deepEqual(res.body.functionsUsed, ["denial_reasons"]);
    assert.ok(res.body.data.some((row) => row.reason === "TOO_FAR" && row.count >= 1), JSON.stringify(res.body.data));
  });
});
