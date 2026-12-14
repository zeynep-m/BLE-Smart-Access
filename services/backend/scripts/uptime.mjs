// Uptime / health-check monitor. Node 18+, no npm packages needed.
//
// Usage (PowerShell, from services/backend):  node scripts/uptime.mjs            (default: every 5 s for 1 hour)
// Optional:  $env:API_BASE="http://localhost:3000"  $env:INTERVAL_S="5"  $env:HOURS="1"
// Stop early with Ctrl+C: the summary is still printed and saved.
//
// Every INTERVAL_S seconds it calls GET /health (backend) and GET /healthz (CE service, port 8100).
// A check counts as "up" if the answer is HTTP 200 within 2 seconds.
// Result: availability % per service, number of failures, and the longest outage.

import { appendFileSync, writeFileSync } from "node:fs";

const BACKEND = (process.env.API_BASE ?? "http://localhost:3000").replace(/\/$/, "");
const CE = (process.env.CE_URL ?? "http://localhost:8100").replace(/\/$/, "");
const INTERVAL = Number(process.env.INTERVAL_S ?? 5) * 1000;
const HOURS = Number(process.env.HOURS ?? 1);
const started = new Date();
const stamp = started.toISOString().replace(/[:.]/g, "-").slice(0, 19);
const logFile = new URL(`./uptime-log-${stamp}.csv`, import.meta.url);
const sumFile = new URL(`./uptime-summary-${stamp}.txt`, import.meta.url);
writeFileSync(logFile, "time,service,ok,status,ms\n");

const targets = [
  { name: "backend /health", url: `${BACKEND}/health` },
  { name: "CE /healthz", url: `${CE}/healthz` },
];
for (const t of targets) Object.assign(t, { checks: 0, up: 0, lat: [], downSince: null, longestMs: 0, outages: 0 });

async function check(t) {
  const s = performance.now();
  let status = "ERR";
  try {
    const res = await fetch(t.url, { signal: AbortSignal.timeout(2000) });
    status = res.status;
    await res.text();
  } catch (e) { status = e.name === "TimeoutError" ? "TIMEOUT" : "DOWN"; }
  const ms = performance.now() - s;
  const ok = status === 200;
  const now = Date.now();
  t.checks++;
  if (ok) {
    t.up++; t.lat.push(ms);
    if (t.downSince) { t.longestMs = Math.max(t.longestMs, now - t.downSince); t.downSince = null; }
  } else if (!t.downSince) { t.downSince = now; t.outages++; console.log(`${new Date().toLocaleTimeString()}  ${t.name} DOWN (${status})`); }
  appendFileSync(logFile, `${new Date().toISOString()},${t.name},${ok ? 1 : 0},${status},${ms.toFixed(1)}\n`);
}

function summary() {
  const end = new Date();
  const lines = [`Uptime check ${started.toISOString()} -> ${end.toISOString()} (${((end - started) / 60000).toFixed(1)} min, every ${INTERVAL / 1000} s)`];
  for (const t of targets) {
    if (t.downSince) t.longestMs = Math.max(t.longestMs, Date.now() - t.downSince);
    const lat = [...t.lat].sort((a, b) => a - b);
    const p95 = lat.length ? lat[Math.floor(0.95 * (lat.length - 1))].toFixed(1) : "-";
    lines.push(`${t.name.padEnd(16)} checks ${t.checks}, up ${t.up}, availability ${(t.checks ? (100 * t.up) / t.checks : 0).toFixed(3)}%, outages ${t.outages}, longest outage ${(t.longestMs / 1000).toFixed(0)} s, p95 ${p95} ms`);
  }
  writeFileSync(sumFile, lines.join("\n") + "\n");
  console.log("\n" + lines.join("\n") + `\nSaved: ${decodeURIComponent(sumFile.pathname).replace(/^\/([A-Za-z]:)/, "$1")}`);
}

console.log(`Checking ${targets.map((t) => t.url).join(" and ")} every ${INTERVAL / 1000} s for ${HOURS} h. Ctrl+C to stop early.`);
const endAt = Date.now() + HOURS * 3600_000;
let stop = false;
process.on("SIGINT", () => { stop = true; });
let n = 0;
while (!stop && Date.now() < endAt) {
  await Promise.all(targets.map(check));
  if (++n % 60 === 0) console.log(`${new Date().toLocaleTimeString()}  ${n} checks done, ${targets.map((t) => `${t.name} ${((100 * t.up) / t.checks).toFixed(2)}%`).join(", ")}`);
  const wait = INTERVAL - ((Date.now() - started) % INTERVAL);
  await new Promise((r) => { const id = setTimeout(r, wait); process.once("SIGINT", () => { clearTimeout(id); r(); }); });
}
summary();
