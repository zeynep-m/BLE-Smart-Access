// SW-T43 API stress test. Node 18+ (built-in fetch), no npm packages needed.
//
// Usage (PowerShell, backend + CE + DB running):
//   node scripts/stress-test.mjs   (from services/backend)
// Optional settings (environment variables):
//   $env:ADMIN_PASSWORD="<the password you set with src/auth/set-password.js>"   (required)
//   $env:API_BASE="http://localhost:3000"   $env:ADMIN_EMAIL="user001@example.test"
//   $env:REQUESTS="200"   $env:LEVELS="1,10,50"
//
// What it does:
//   1. Logs in as the admin, creates a test door "stress-door-<tag>" and REQUESTS test users
//      (stress-<tag>-<n>@example.test) with a permission on that door.
//   2. For each endpoint and each concurrency level, sends REQUESTS requests and measures
//      requests/second, p50/p95/p99 latency and error rate.
//   3. Disables the test users and the test door at the end (they stay in the DB as disabled rows).
// Results are printed and saved to stress-results-<tag>.txt next to this file.

import { createHmac, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

const BASE = (process.env.API_BASE ?? "http://localhost:3000").replace(/\/$/, "") + "/api/v1";
const ROOT = BASE.replace(/\/api\/v1$/, "");
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? "user001@example.test";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  console.error("Set ADMIN_PASSWORD to the local admin password (see src/auth/set-password.js).");
  process.exit(1);
}
const N = Number(process.env.REQUESTS ?? 200);
const LEVELS = (process.env.LEVELS ?? "1,10,50").split(",").map(Number);
const tag = randomBytes(3).toString("hex");
const lines = [];
const out = (s = "") => { console.log(s); lines.push(s); };

async function call(method, path, { token, body, headers = {}, raw } = {}) {
  const res = await fetch(path.startsWith("http") ? path : BASE + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

function must(res, what, ok = [200, 201]) {
  if (!ok.includes(res.status)) {
    console.error(`\nSETUP FAILED: ${what} -> HTTP ${res.status}\n${res.text.slice(0, 400)}`);
    process.exit(1);
  }
  return res.json;
}

async function pool(items, concurrency, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  }));
}

async function run(name, concurrency, makeRequest, okStatuses) {
  const lat = [];
  const errors = {};
  let failed = 0;
  const t0 = performance.now();
  await pool([...Array(N).keys()], concurrency, async (i) => {
    const s = performance.now();
    let status;
    try { status = (await makeRequest(i)).status; } catch (e) { status = "NETWORK:" + (e.cause?.code ?? e.message); }
    lat.push(performance.now() - s);
    if (!okStatuses.includes(status)) { failed++; errors[status] = (errors[status] ?? 0) + 1; }
  });
  const secs = (performance.now() - t0) / 1000;
  lat.sort((a, b) => a - b);
  const p = (q) => lat[Math.min(lat.length - 1, Math.floor(q * lat.length))].toFixed(1);
  const row = [name.padEnd(22), String(concurrency).padStart(4), String(N).padStart(5), (N / secs).toFixed(0).padStart(7),
    p(0.5).padStart(8), p(0.95).padStart(8), p(0.99).padStart(8), ((100 * failed) / N).toFixed(1).padStart(6) + "%"].join(" ");
  out(row + (failed ? "   errors: " + JSON.stringify(errors) : ""));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- setup ----------
console.log(`Backend: ${ROOT}   test tag: ${tag}   requests per run: ${N}   concurrency: ${LEVELS.join(", ")}`);
must(await call("GET", ROOT + "/health"), "GET /health (is the backend running?)");
const admin = must(await call("POST", "/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, client: "dashboard" } }), "admin login (check ADMIN_EMAIL / ADMIN_PASSWORD)");
const adminToken = admin.accessToken;

const deviceRef = "ACD-" + String(9000 + Math.floor(Math.random() * 1000));
const door = must(await call("POST", "/doors", { token: adminToken, body: { name: `stress-door-${tag}`, deviceId: deviceRef } }), "create test door (is the CE service running on 8100?)");
const doorKey = Buffer.from(door.doorKey, "hex");
console.log(`Test door created: bleId ${door.bleId}`);

process.stdout.write(`Creating ${N} test users`);
const password = "stress-password-" + tag;
const users = new Array(N);
await pool([...Array(N).keys()], 10, async (i) => {
  const u = must(await call("POST", "/users", { token: adminToken, body: { email: `stress-${tag}-${i}@example.test`, fullName: `Stress ${i}`, role: "user", initialPassword: password } }), "create test user");
  must(await call("POST", "/permissions", { token: adminToken, body: { userId: u.id, doorId: door.id } }), "create permission");
  const login = must(await call("POST", "/auth/login", { body: { email: `stress-${tag}-${i}@example.test`, password, client: "mobile" } }), "test user login");
  users[i] = { id: u.id, token: login.accessToken };
  if (i % 20 === 0) process.stdout.write(".");
});
console.log(" done\n");

// ---------- runs ----------
out(`SW-T43 stress test, ${new Date().toISOString()}, backend ${ROOT}, ${N} requests per run`);
out(["endpoint".padEnd(22), "conc", "    n", "  req/s", " p50(ms)", " p95(ms)", " p99(ms)", "  error"].join(" "));

for (const c of LEVELS) await run("GET /health", c, () => call("GET", ROOT + "/health"), [200]);
for (const c of LEVELS) await run("GET /users", c, () => call("GET", "/users?limit=50", { token: adminToken }), [200]);
for (const c of LEVELS) await run("POST /auth/login", c, (i) => call("POST", "/auth/login", { body: { email: `stress-${tag}-${i}@example.test`, password, client: "mobile" } }), [200]);

let seq = 0;
const bootId = 1;
for (const c of LEVELS) {
  await run("POST /doors/{id}/logs", c, () => {
    const s = ++seq;
    const raw = JSON.stringify({ type: "log-batch", doorId: door.bleId, bootId, uptimeMs: 1_000_000 + s,
      records: [{ seq: s, bootId, uptimeMs: 1_000_000 + s - 5, event: "DENIED", reason: "BAD_SIGNATURE", userId: null, credentialId: null, rssi: -60, offline: false }] });
    const tagHex = createHmac("sha256", doorKey).update(`ce-logbatch/v1\n${raw}`).digest("hex");
    return call("POST", `/doors/${door.bleId}/logs`, { raw, headers: { "content-type": "application/json", "x-ce-tag": tagHex } });
  }, [200]);
}

// One outstanding credential per user for 60 s: each user asks once per run, and we wait 65 s between runs.
for (const [k, c] of LEVELS.entries()) {
  if (k > 0) { console.log("  (waiting 65 s so the previous credentials expire)"); await sleep(65_000); }
  await run("POST /access/credentials", c, (i) => call("POST", "/access/credentials", {
    token: users[i].token, body: { doorId: door.bleId, deviceChallenge: randomBytes(16).toString("base64url"), rssi: -60 },
  }), [201]);
}

// ---------- cleanup ----------
process.stdout.write("\nDisabling test users and door");
await pool(users, 10, async (u) => { await call("PATCH", `/users/${u.id}`, { token: adminToken, body: { status: "disabled" } }); });
await call("PATCH", `/doors/${door.id}`, { token: adminToken, body: { status: "disabled" } });
console.log(" done");
const file = new URL(`./stress-results-${tag}.txt`, import.meta.url);
writeFileSync(file, lines.join("\n") + "\n");
console.log(`\nSaved: ${file.pathname.replace(/^\/([A-Za-z]:)/, "$1")}`);
