// Checks that need no database: input validation, query parsing, response mapping, door key.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { toApiLog, isLogId } from "./access-logs/access-logs.js";
import { toApiDoor, validateDoorCreate, validateDoorUpdate } from "./doors/doors.js";
import { decodeCursor, encodeCursor, readQuery } from "./lib/query.js";
import { fromScheduleRule, toApiPermission, toScheduleRule, validatePermissionCreate, validatePermissionUpdate } from "./permissions/permissions.js";

const fields = (fn) => {
  try {
    fn();
  } catch (error) {
    assert.equal(error.code, "VALIDATION_FAILED");
    return error.details.map((d) => d.field).sort();
  }
  assert.fail("expected VALIDATION_FAILED");
};

const USER = "7a2e1d3f-9b4c-4d2f-8e6b-3c6f5a7b9d02";
const DOOR = "3f44d780-d114-46ed-8d3d-10c0c086a87b";

describe("door input", () => {
  test("create fills contract defaults and trims text", () => {
    assert.deepEqual(validateDoorCreate({ name: " Lab ", deviceId: "ACD-0001" }), {
      name: "Lab", location: null, deviceId: "ACD-0001", offlineMode: "enabled", rssiThreshold: -70, failMode: "fail_secure",
    });
  });

  test("create reports every bad field", () => {
    assert.deepEqual(
      fields(() => validateDoorCreate({ name: "", deviceId: "ACD-1", rssiThreshold: 1, failMode: "x", offlineMode: "y", z: 1 })),
      ["deviceId", "failMode", "name", "offlineMode", "rssiThreshold", "z"],
    );
    assert.deepEqual(fields(() => validateDoorCreate({})), ["deviceId", "name"]);
  });

  test("update needs at least one known field; status is allowed only on update", () => {
    assert.deepEqual(fields(() => validateDoorUpdate({})), ["body"]);
    assert.deepEqual(fields(() => validateDoorUpdate({ status: "gone" })), ["status"]);
    assert.deepEqual(validateDoorUpdate({ status: "maintenance", location: "  " }), { status: "maintenance", location: null });
    assert.deepEqual(fields(() => validateDoorCreate({ name: "A", deviceId: "ACD-0001", status: "active" })), ["status"]);
  });

  test("row maps to the Door schema", () => {
    const door = toApiDoor({
      door_id: DOOR, ble_id: "19", display_name: "Lab", location_label: null, door_status: "active",
      offline_mode: "enabled", rssi_threshold: -70, fail_mode: "fail_secure", created_at: "2026-11-21T10:00:00Z",
      updated_at: "2026-11-21T10:00:00Z", device_ref: "ACD-0001", device_status: "active", last_sync_at: null,
      firmware_version: null, online: false,
    });
    assert.equal(door.bleId, 19);
    assert.equal(door.deviceId, "ACD-0001");
    assert.deepEqual(door.connectivity, { online: false, lastSyncAt: null, firmwareVersion: null });
  });
});

describe("permission input", () => {
  const schedule = { days: ["MON", "FRI"], startTime: "08:00", endTime: "18:00" };

  test("valid create passes", () => {
    const body = { userId: USER, doorId: DOOR, schedule, validFrom: "2026-11-21T08:00:00Z" };
    assert.deepEqual(validatePermissionCreate(body), body);
  });

  test("bad ids, schedule and times are all reported", () => {
    assert.deepEqual(
      fields(() => validatePermissionCreate({
        userId: "u", doorId: "d", validFrom: "today",
        schedule: { days: ["MON", "MON"], startTime: "9:00", endTime: "25:00", timezone: "Mars/Base" },
      })),
      ["doorId", "schedule.days", "schedule.endTime", "schedule.startTime", "schedule.timezone", "userId", "validFrom"],
    );
    assert.deepEqual(
      fields(() => validatePermissionCreate({ userId: USER, doorId: DOOR, schedule: { ...schedule, endTime: "07:00" } })),
      ["schedule.endTime"],
    );
  });

  test("update accepts null to clear schedule and dates", () => {
    assert.deepEqual(validatePermissionUpdate({ schedule: null, validUntil: null }), { schedule: null, validUntil: null });
    assert.deepEqual(fields(() => validatePermissionUpdate({})), ["body"]);
    assert.deepEqual(fields(() => validatePermissionUpdate({ userId: USER })), ["userId"]);
  });

  test("empty schedule_rule means 24/7 (schedule null)", () => {
    const row = { grant_id: "g", user_id: USER, door_id: DOOR, schedule_rule: {}, valid_from: "2026-11-21T08:00:00Z",
      valid_until: null, created_at: "2026-11-21T08:00:00Z", granted_by_user_id: USER };
    assert.equal(toApiPermission(row).schedule, null);
    assert.deepEqual(toApiPermission({ ...row, schedule_rule: { always: true } }).schedule, null);
  });

  test("schedule is stored in the CE policy engine format and read back", () => {
    const rule = toScheduleRule({ days: ["FRI", "MON"], startTime: "08:00", endTime: "18:00" });
    assert.deepEqual(rule, { days: [1, 5], start: "08:00", end: "18:00", time_zone: "Europe/Istanbul" });
    assert.deepEqual(toScheduleRule(null), {});
    assert.deepEqual(fromScheduleRule(rule), { days: ["MON", "FRI"], startTime: "08:00", endTime: "18:00", timezone: "Europe/Istanbul" });
    // rows written in the old API shape still read correctly
    assert.deepEqual(fromScheduleRule(schedule), { ...schedule, timezone: "Europe/Istanbul" });
  });
});

describe("list queries", () => {
  test("defaults and limits", () => {
    const q = readQuery(new URLSearchParams(""), {});
    assert.equal(q.limit, 50);
    assert.equal(q.cursor, null);
    assert.deepEqual(fields(() => readQuery(new URLSearchParams("limit=201"), {})), ["limit"]);
  });

  test("typed filters", () => {
    const q = readQuery(new URLSearchParams(`active=true&doorId=${DOOR}&minRiskScore=0.5&decision=DENIED`), {
      active: "boolean", doorId: "uuid", minRiskScore: "number01", decision: ["GRANTED", "DENIED"],
    });
    assert.deepEqual({ active: q.active, doorId: q.doorId, risk: q.minRiskScore, decision: q.decision },
      { active: true, doorId: DOOR, risk: 0.5, decision: "DENIED" });
    assert.deepEqual(
      fields(() => readQuery(new URLSearchParams("active=yes&doorId=1&minRiskScore=&from=now&cursor=x"), {
        active: "boolean", doorId: "uuid", minRiskScore: "number01", from: "timestamp",
      })),
      ["active", "cursor", "doorId", "from", "minRiskScore"],
    );
  });

  test("cursor round-trips", () => {
    assert.deepEqual(decodeCursor(encodeCursor("2026-11-21T10:00:00Z", DOOR)), { time: "2026-11-21T10:00:00.000Z", id: DOOR });
    assert.equal(decodeCursor("not-base64-json"), null);
  });
});

describe("access log mapping", () => {
  test("door event maps to the AccessLog schema", () => {
    const log = toApiLog({
      door_ble_id: "12", device_sequence: "4", occurred_at_device: "2026-11-20T10:00:00Z",
      received_at_server: "2026-11-20T10:05:00Z", user_id: USER, user_name: "Mel", door_id: DOOR, door_name: "Lab",
      credential_ref: "0d9e8f7a-6b5c-4d3e-2f1a-0b9c8d7e6f5a", decision: "denied", reason_code: "TOO_FAR",
    });
    assert.equal(log.id, "door-12-4");
    assert.equal(log.decision, "DENIED");
    assert.equal(log.credentialId, "0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a");
    assert.equal(log.seq, 4);
    assert.equal(log.source, "device");
  });

  test("log ids", () => {
    assert.ok(isLogId("door-12-4"));
    assert.ok(isLogId("dec-9"));
    assert.ok(!isLogId("door-x-1"));
    assert.ok(!isLogId("../etc"));
  });
});
