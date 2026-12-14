// SW-T41 reconnection sync, end to end: the backend, the REAL CE security service and CE's DoorSimulator
// (ce_security.sim.door, the reference for the firmware) syncing over HTTP like a real door.
// 20 cycles of: Wi-Fi down, at least 12 door events (10 granted credentials from CE's policy engine, 2 denials),
// some with a power cut in the middle or a long outage (door offline, offline mode enabled), then Wi-Fi up and a
// sync. Some reconnects lose the ack of the first batch after the backend stored it, so the door uploads the same
// records again. After every reconnect the door's queue must be empty and the backend must hold every record
// exactly once, with the decision, reason and offline flag the door reported. This is the software side of the
// CE-T22 recovery criteria (20 reconnects, >= 10 events each, >= 5 power cuts, no lost records); the same test on
// the ESP32 needs the firmware Wi-Fi sync, which does not exist yet.
// Needs PostgreSQL, the CE service in development mode and Python with services/security's requirements:
//   $env:TEST_DATABASE_URL="..."; $env:CE_TEST_URL="http://localhost:8100"; $env:CE_DOOR_SIM_PYTHON="python"; npm test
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
import { createCeClient } from "../ce/client.js";
import { createDeviceRoutes } from "./device-routes.js";

const dbUrl = process.env.TEST_DATABASE_URL;
const ceUrl = process.env.CE_TEST_URL;
const python = process.env.CE_DOOR_SIM_PYTHON;
const DEV_MASTER_KEY = createHash("sha256").update("ce-security development master key - not for production").digest();
const DEV_INTERNAL_TOKEN = "dev-internal-token";
const SECURITY_DIR = fileURLToPath(new URL("../../../security/", import.meta.url));
const DRIVER = fileURLToPath(new URL("../../test-support/door_sim_driver.py", import.meta.url));

const CYCLES = 20;
const GRANTED_PER_CYCLE = 10;
const POWER_CUT_CYCLES = new Set([2, 6, 10, 14, 18]); // 5 power cuts, each in the middle of an outage
const LONG_OUTAGE_CYCLES = new Set([4, 9, 14, 19]); // > 10 min without sync: the door is offline
const LOST_ACK_CYCLES = new Set([1, 5, 9, 13, 17]); // the first batch is stored but its ack never arrives

const ceHealth = ceUrl ? await fetch(new URL("/healthz", ceUrl)).then((r) => r.json()).catch(() => null) : null;
const skip = (!(dbUrl && ceUrl) && "TEST_DATABASE_URL and CE_TEST_URL are not both set") ||
  (!python && "CE_DOOR_SIM_PYTHON is not set") ||
  (ceHealth?.key_id !== "ce-door-key/v1" && `CE service is not credential v1 (key_id ${ceHealth?.key_id})`);

function startDoor() {
  const child = spawn(python, [DRIVER], { env: { ...process.env, PYTHONPATH: SECURITY_DIR }, stdio: ["pipe", "pipe", "pipe"] });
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

describe("SW-T41 reconnection sync: backend + real CE + CE DoorSimulator", { skip }, () => {
  let pool;
  let server;
  let door;
  let bleId;
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const userId = randomUUID();
  let userBleId;
  const doorId = randomUUID();
  const deviceId = randomUUID();

  // A credential from CE's policy engine for the door's current challenge, as the app would get it.
  async function credential() {
    const { challenge } = await door.send({ op: "challenge" });
    const res = await fetch(new URL("/internal/v1/access/check", ceUrl), {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": DEV_INTERNAL_TOKEN },
      body: JSON.stringify({
        user_id: userId, door_id: doorId, device_challenge: challenge,
        context: {
          user: { user_id: userId, ble_id: userBleId, account_status: "active" },
          door: { door_id: doorId, ble_id: bleId, door_status: "active", device_id: deviceId, device_status: "active",
            policy_version: 1 },
          grants: [{
            grant_id: randomUUID(), door_id: doorId, access_role: "member", grant_status: "active",
            valid_from: new Date(Date.now() - 3_600_000).toISOString(), valid_until: null, schedule_rule: {},
          }],
          outstanding_credential: null,
        },
      }),
    });
    assert.equal(res.status, 200);
    const decision = await res.json();
    assert.equal(decision.decision, "GRANTED");
    return decision.credential.blob;
  }

  const stored = async () => (await pool.query(
    `SELECT device_sequence, decision, reason_code, offline_review_required FROM access_events
     WHERE device_id = $1 ORDER BY device_sequence`,
    [deviceId],
  )).rows.map((r) => ({ seq: Number(r.device_sequence), decision: r.decision, reason: r.reason_code, offline: r.offline_review_required }));

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: dbUrl });
    await pool.query("INSERT INTO users (user_id, email, email_normalized, system_role) VALUES ($1, $2, $2, 'admin')",
      [adminId, `t41-admin-${tag}@example.com`]);
    const user = await pool.query(
      "INSERT INTO users (user_id, email, email_normalized, system_role) VALUES ($1, $2, $2, 'member') RETURNING ble_id",
      [userId, `t41-user-${tag}@example.com`],
    );
    userBleId = Number(user.rows[0].ble_id);
    const { rows } = await pool.query(
      "INSERT INTO doors (door_id, display_name, offline_mode) VALUES ($1, $2, 'enabled') RETURNING ble_id",
      [doorId, `T41 door ${tag}`],
    );
    bleId = Number(rows[0].ble_id);
    await pool.query(
      `INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version, key_id)
       VALUES ($1, $2, $3, 'active', 1, 'ce-door-key/v1')`,
      [deviceId, doorId, `T41-${tag}`],
    );
    const handle = createDeviceRoutes({
      pool, ce: createCeClient({ baseUrl: ceUrl, token: DEV_INTERNAL_TOKEN }), limitRevocations: () => {},
    });
    server = createServer(async (request, response) => {
      if (!(await handle(request, response))) response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    door = startDoor();
    const keyHex = createHmac("sha256", DEV_MASTER_KEY).update(`ce-door-key/v1/${bleId}`).digest("hex");
    await door.send({ op: "init", bleId, keyHex, dir: mkdtempSync(join(tmpdir(), "door-t41-")), offlineMode: "enabled",
      backendUrl: `http://localhost:${server.address().port}` });
    assert.equal((await door.send({ op: "sync" })).ok, true);
  });

  after(async () => {
    door?.stop();
    server?.close();
    if (!pool) return;
    await pool.query("DELETE FROM access_events WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM door_devices WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM doors WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[adminId, userId]]);
    await pool.end();
  });

  test(`${CYCLES} reconnects, ${POWER_CUT_CYCLES.size} power cuts, lost acks: every record arrives exactly once`, async (t) => {
    const expected = []; // what the door reported, in order
    let powerCuts = 0;
    let lostAcks = 0;
    let duplicates = 0;
    for (let cycle = 0; cycle < CYCLES; cycle += 1) {
      await door.send({ op: "network", up: false });
      if (LONG_OUTAGE_CYCLES.has(cycle)) {
        assert.equal((await door.send({ op: "advance", ms: 11 * 60_000 })).offline, true, "no sync for 11 min: offline");
      }
      // Only a grant made while offline needs a review (ADR-0003); an offline denial is stored without the flag.
      const record = (r) => expected.push({ decision: r.ok ? "granted" : "denied", reason: r.reason, offline: r.ok && r.offline });
      for (let i = 0; i < GRANTED_PER_CYCLE; i += 1) {
        if (i === GRANTED_PER_CYCLE / 2 && POWER_CUT_CYCLES.has(cycle)) {
          await door.send({ op: "reboot" });
          powerCuts += 1;
        }
        await door.send({ op: "advance", ms: 3_000 });
        const r = await door.send({ op: "present", blob: await credential(), rssi: -60 });
        assert.equal(r.ok, true, `cycle ${cycle} unlock ${i}: ${r.reason}`);
        record(r);
      }
      // Two denials the door must log too: a malformed write and a valid credential from too far away.
      const bad = await door.send({ op: "present", blob: "AAAA", rssi: -60 });
      assert.equal(bad.reason, "BAD_FORMAT");
      record(bad);
      const far = await door.send({ op: "present", blob: await credential(), rssi: -95 });
      assert.equal(far.reason, "TOO_FAR");
      record(far);
      assert.ok((await door.send({ op: "queued" })).queued >= 12, "the records wait on the door while Wi-Fi is down");
      assert.equal((await door.send({ op: "sync" })).reason, "OFFLINE", "no upload without Wi-Fi");

      await door.send({ op: "network", up: true });
      if (LOST_ACK_CYCLES.has(cycle)) {
        await door.send({ op: "dropNextAck" });
        const lost = await door.send({ op: "sync" });
        assert.deepEqual([lost.ok, lost.reason], [false, "NETWORK_ERROR"], "the ack was lost");
        assert.ok((await door.send({ op: "queued" })).queued > 0, "without an ack the door keeps the batch");
        lostAcks += 1;
      }
      const sync = await door.send({ op: "sync" });
      assert.equal(sync.ok, true, `cycle ${cycle}: ${sync.reason} ${sync.error ?? ""}`);
      duplicates += sync.duplicates;
      assert.equal((await door.send({ op: "queued" })).queued, 0, "everything uploaded and acknowledged");

      // No lost or doubled records after this reconnect: the backend has exactly what the door logged so far.
      const rows = await stored();
      assert.equal(rows.length, expected.length, `cycle ${cycle}: stored rows`);
      assert.deepEqual(rows.map((r) => r.seq), expected.map((_, i) => i + 1), "sequence 1..n, no gaps, no repeats");
      assert.deepEqual(rows.map(({ decision, reason, offline }) => ({ decision, reason, offline })), expected);
    }
    assert.equal(powerCuts, 5);
    assert.equal(lostAcks, 5);
    assert.ok(duplicates > 0, "re-sent records after a lost ack were recognised as duplicates, not stored twice");
    assert.equal(expected.length, CYCLES * (GRANTED_PER_CYCLE + 2));
    assert.ok(expected.some((e) => e.offline && e.decision === "granted"), "offline grants (flagged for review) were synced too");
    t.diagnostic(`records ${expected.length}, offline grants ${expected.filter((e) => e.offline).length}, ` +
      `power cuts ${powerCuts}, lost acks ${lostAcks}, duplicates ignored ${duplicates}`);
  });
});
