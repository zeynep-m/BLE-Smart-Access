// End to end (review of PR #50): a door record queued across a power cut, from the door to the risk score.
// CE's DoorSimulator logs an entry, loses power (new boot, queue kept) and uploads it; the REAL CE security
// service marks it time_source = server_receipt; GET /access-logs returns it with timeSource; then CE's REAL
// score_job (services/analytics-assistant) reads the logs with a ce-risk service token, scores them and
// writes the scores back. The record's time is the upload time, so its score must not carry time-of-day
// factors; an entry logged after the reboot at the same moment (exact time) still does.
// Needs PostgreSQL, the CE service in development mode, Python with services/security's requirements and
// Python with services/analytics-assistant's requirements:
//   $env:TEST_DATABASE_URL="..."; $env:CE_TEST_URL="http://localhost:8100"; $env:CE_DOOR_SIM_PYTHON="python"
//   $env:CE_ASSISTANT_PYTHON="<venv>\Scripts\python"; npm test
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
import { createAdminRoutes } from "../admin-routes.js";
import { createAuth } from "../auth/index.js";
import { createJwtKeys, generateTestKey } from "../auth/jwt.js";
import { hashPassword } from "../auth/passwords.js";
import { createPgAuthStore } from "../auth/pg-store.js";
import { createMemoryServiceClientStore } from "../auth/service-clients.js";
import { createCeClient } from "../ce/client.js";
import { createDeviceRoutes } from "../device/device-routes.js";
import { createClientRateLimiter, createRiskRoutes } from "./risk.js";

const dbUrl = process.env.TEST_DATABASE_URL;
const ceUrl = process.env.CE_TEST_URL;
const doorPython = process.env.CE_DOOR_SIM_PYTHON;
const analyticsPython = process.env.CE_ASSISTANT_PYTHON;
const DEV_MASTER_KEY = createHash("sha256").update("ce-security development master key - not for production").digest();
const DEV_INTERNAL_TOKEN = "dev-internal-token";
const SECURITY_DIR = fileURLToPath(new URL("../../../security/", import.meta.url));
const ANALYTICS_DIR = fileURLToPath(new URL("../../../analytics-assistant/", import.meta.url));
const DRIVER = fileURLToPath(new URL("../../test-support/door_sim_driver.py", import.meta.url));
const SECRET = "power-cut-test-secret-0123456789";
// FACTOR_TEXT entries of ce_analytics/model.py that come from the time of the event.
const TIME_FACTORS = ["unusual time of day", "far from the user's usual hour", "outside the user's usual hours",
  "weekend activity", "burst of events within 2 minutes", "several doors within 2 minutes",
  "many denials within 10 minutes", "several doors within 10 minutes", "unusual gap since previous event"];

const ceHealth = ceUrl ? await fetch(new URL("/healthz", ceUrl)).then((r) => r.json()).catch(() => null) : null;
const skip = (!(dbUrl && ceUrl) && "TEST_DATABASE_URL and CE_TEST_URL are not both set") ||
  (!doorPython && "CE_DOOR_SIM_PYTHON is not set") ||
  (!analyticsPython && "CE_ASSISTANT_PYTHON is not set (Python with services/analytics-assistant's requirements)") ||
  (ceHealth?.key_id !== "ce-door-key/v1" && `CE service is not credential v1 (key_id ${ceHealth?.key_id})`);

function startDoor() {
  const child = spawn(doorPython, [DRIVER], { env: { ...process.env, PYTHONPATH: SECURITY_DIR }, stdio: ["pipe", "pipe", "pipe"] });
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

// Runs `python -m ce_analytics.score_job` once against the test backend; resolves with its output.
function runScoreJob(backendUrl, stateDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(analyticsPython, ["-m", "ce_analytics.score_job", "--state", join(stateDir, "state.json")], {
      cwd: ANALYTICS_DIR,
      env: { ...process.env, CE_BACKEND_URL: backendUrl, CE_CLIENT_ID: "ce-risk", CE_CLIENT_SECRET: SECRET },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`score_job exited ${code}:\n${out}`))));
  });
}

describe("power cut end to end: DoorSimulator + real CE + backend + real score_job", { skip }, () => {
  let pool;
  let server;
  let baseUrl;
  let door;
  let bleId;
  let user;
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const userId = randomUUID();
  const doorId = randomUUID();
  const deviceId = randomUUID();

  // A credential from CE's policy engine for the door's current challenge (what POST /access/credentials does).
  async function credential() {
    const { challenge } = await door.send({ op: "challenge" });
    const grant = (await pool.query("SELECT grant_id, valid_from FROM access_grants WHERE user_id = $1", [userId])).rows[0];
    const res = await fetch(new URL("/internal/v1/access/check", ceUrl), {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": DEV_INTERNAL_TOKEN },
      body: JSON.stringify({
        user_id: userId, door_id: doorId, device_challenge: challenge,
        context: {
          user: { user_id: userId, ble_id: user.bleId, account_status: "active" },
          door: { door_id: doorId, ble_id: bleId, door_status: "active", device_id: deviceId, device_status: "active", policy_version: 1 },
          grants: [{ grant_id: grant.grant_id, door_id: doorId, access_role: "member", grant_status: "active",
            valid_from: grant.valid_from.toISOString(), valid_until: null, schedule_rule: {} }],
          outstanding_credential: null,
        },
      }),
    });
    const body = await res.json();
    assert.equal(body.decision, "GRANTED", JSON.stringify(body));
    return body.credential.blob;
  }
  const logOf = async (bootId) => (await pool.query(
    `SELECT event_id, time_source, occurred_at_device, received_at_server FROM access_events
     WHERE door_id = $1 AND device_boot_id = $2`, [doorId, bootId])).rows;

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: dbUrl });
    await pool.query("INSERT INTO users (user_id, email, email_normalized, system_role) VALUES ($1, $2, $2, 'admin')",
      [adminId, `pc-admin-${tag}@example.com`]);
    const { rows: [u] } = await pool.query(
      "INSERT INTO users (user_id, email, email_normalized, system_role) VALUES ($1, $2, $2, 'member') RETURNING ble_id",
      [userId, `pc-user-${tag}@example.com`]);
    user = { bleId: Number(u.ble_id) };
    const { rows: [d] } = await pool.query(
      "INSERT INTO doors (door_id, display_name, offline_mode) VALUES ($1, $2, 'enabled') RETURNING ble_id",
      [doorId, `Power cut door ${tag}`]);
    bleId = Number(d.ble_id);
    await pool.query(
      `INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version, key_id)
       VALUES ($1, $2, $3, 'active', 1, 'ce-door-key/v1')`, [deviceId, doorId, `PC-${tag}`]);
    await pool.query(
      `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id, schedule_rule)
       VALUES ($1, $2, $3, 'member', now() - interval '60 days', $4, '{}')`, [randomUUID(), userId, doorId, adminId]);
    // Four weeks of habit: about five entries a day, always 12 hours away from the time this test runs.
    const habit = [];
    for (let day = 1; day <= 25; day++) {
      for (let k = 0; k < 5; k++) habit.push([day, k]);
    }
    for (const [i, [day, k]] of habit.entries()) {
      await pool.query(
        `INSERT INTO access_events (event_id, door_id, device_id, device_sequence, user_id, decision, reason_code,
           occurred_at_device, received_at_server, rssi_dbm, time_source, device_boot_id)
         VALUES ($1, $2, $3, $4, $5, 'granted', 'OK', now() - make_interval(days => $6, hours => 12, mins => $7),
           now() - make_interval(days => $6, hours => 12, mins => $7), -60, 'device_uptime', 0)`,
        [randomUUID(), doorId, deviceId, 1_000_000 + i, userId, day, k * 7]);
    }

    const services = createMemoryServiceClientStore();
    services.add({ clientId: "ce-risk", secretHash: await hashPassword(SECRET) });
    const { authService, serviceTokens, handleAuthRoute } = createAuth({
      store: createPgAuthStore(pool), serviceStore: services, keys: createJwtKeys([generateTestKey("pc")]),
    });
    const handleRisk = createRiskRoutes({ pool, authService, serviceTokens, limit: createClientRateLimiter({ max: 100, windowMs: 60_000 }) });
    const handleAdmin = createAdminRoutes({ authService, serviceTokens, pool });
    const handleDevice = createDeviceRoutes({ pool, ce: createCeClient({ baseUrl: ceUrl, token: DEV_INTERNAL_TOKEN }), limitRevocations: () => {} });
    server = createServer(async (request, response) => {
      // Other test files write logs to the same database at the same time: score_job sees this door only.
      if (request.url.startsWith("/api/v1/access-logs?")) request.url += `&doorId=${doorId}`;
      if (await handleAuthRoute(request, response)) return;
      if (await handleDevice(request, response)) return;
      if (await handleRisk(request, response)) return;
      if (await handleAdmin(request, response)) return;
      response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
    door = startDoor();
    const keyHex = createHmac("sha256", DEV_MASTER_KEY).update(`ce-door-key/v1/${bleId}`).digest("hex");
    await door.send({ op: "init", bleId, keyHex, dir: mkdtempSync(join(tmpdir(), "door-")), offlineMode: "enabled", backendUrl: baseUrl });
    assert.equal((await door.send({ op: "sync" })).ok, true);
  });

  after(async () => {
    door?.stop();
    server?.close();
    if (!pool) return;
    await pool.query("DELETE FROM access_events WHERE door_id = $1", [doorId]); // cascades to risk_scores
    await pool.query("DELETE FROM access_grants WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM door_devices WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM doors WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[userId, adminId]]);
    await pool.end();
  });

  test("a log recovered after a power cut is listed with timeSource server_receipt and scored without time factors", async () => {
    // Boot 1: an entry is logged, then the power goes before the door syncs.
    assert.equal((await door.send({ op: "present", blob: await credential(), rssi: -60 })).ok, true);
    assert.deepEqual(await door.send({ op: "reboot" }), { bootId: 2 });
    // Boot 2: the queue survived; the upload carries the boot-1 record, which cannot be placed in time.
    assert.equal((await door.send({ op: "sync" })).ok, true);
    const [recovered] = await logOf(1);
    assert.equal(recovered.time_source, "server_receipt");
    // Control: an entry logged after the reboot, at the same moment, has an exact time.
    assert.equal((await door.send({ op: "present", blob: await credential(), rssi: -60 })).ok, true);
    assert.equal((await door.send({ op: "sync" })).ok, true);
    const [exact] = await logOf(2);
    assert.equal(exact.time_source, "device_uptime");

    // What CE reads: GET /access-logs with a ce-risk token and from= (score_job reads the last 30 days).
    const token = (await (await fetch(`${baseUrl}/api/v1/auth/service-token`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId: "ce-risk", clientSecret: SECRET }),
    })).json()).accessToken;
    const from = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const page = await (await fetch(`${baseUrl}/api/v1/access-logs?from=${from}&limit=200`, { headers: { authorization: `Bearer ${token}` } })).json();
    const byId = Object.fromEntries(page.data.map((l) => [l.id, l]));
    assert.equal(byId[`evt-${recovered.event_id}`]?.timeSource, "server_receipt", "found by from= and marked");
    assert.equal(byId[`evt-${exact.event_id}`]?.timeSource, "device_uptime");

    // CE's real score_job: reads, scores and writes back with risk:write.
    const output = await runScoreJob(baseUrl, mkdtempSync(join(tmpdir(), "score-")));
    assert.match(output, /\d+ stored, 0 rejected/, output);
    const scores = Object.fromEntries((await pool.query(
      "SELECT event_id, score::float AS score, top_factors FROM risk_scores WHERE event_id = ANY($1)",
      [[recovered.event_id, exact.event_id]])).rows.map((r) => [r.event_id, r]));
    const recoveredScore = scores[recovered.event_id];
    const exactScore = scores[exact.event_id];
    assert.ok(recoveredScore && exactScore, "both logs were scored and stored");
    assert.deepEqual(recoveredScore.top_factors.filter((f) => TIME_FACTORS.includes(f)), [],
      `upload time is not used as access time: ${JSON.stringify(recoveredScore.top_factors)}`);
    assert.ok(exactScore.top_factors.some((f) => TIME_FACTORS.includes(f)),
      `the same moment with an exact time is 12 h off the habit: ${JSON.stringify(exactScore.top_factors)}`);
    assert.ok(recoveredScore.score < exactScore.score);
    // The dashboard sees the stored score on the log.
    const shown = await (await fetch(`${baseUrl}/api/v1/access-logs/evt-${recovered.event_id}`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal(shown.riskScore, recoveredScore.score);
  });
});
