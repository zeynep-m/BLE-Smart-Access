const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function loadAdapter(filename, imports) {
  const source = readFileSync(path.join(__dirname, filename), "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(javascript, {
    exports,
    require: (name) => {
      if (!(name in imports)) throw new Error(`Unexpected dependency: ${name}`);
      return imports[name];
    },
    atob,
    btoa,
    setTimeout,
    clearTimeout,
  }, { filename });
  return exports;
}

const constants = {
  ACCESS_SERVICE_UUID: "service-id",
  DEVICE_STATUS_CHARACTERISTIC_UUID: "status-id",
  CHALLENGE_CHARACTERISTIC_UUID: "challenge-id",
  ACCESS_REQUEST_CHARACTERISTIC_UUID: "request-id",
  ACCESS_RESPONSE_CHARACTERISTIC_UUID: "response-id",
};
const { startAccessDeviceScan } = loadAdapter("scanner.ts", { "./constants": constants });
const { readAdvertisedDoorBleId, readDeviceStatus, readFreshChallenge, BleProtocolError } =
  loadAdapter("identity.ts", { "./constants": constants });
const { observeBluetoothState } = loadAdapter("permissions.ts", {
  "react-native-ble-plx": { State: { PoweredOn: "PoweredOn" } },
});
const { unlockConnectedDoor } = loadAdapter("unlockAdapter.ts", {
  "./constants": constants,
  "./identity": {
    readDeviceStatus: async () => ({ device_ref: 3, door_ble_id: 42, state: "ready" }),
    readFreshChallenge: async () => ({ challenge: "test-challenge" }),
  },
  "./unlock": require("./unlock.ts"),
  "expo-modules-core": { uuid: { v4: () => "550e8400-e29b-41d4-a716-446655440000" } },
});

test("scanner accepts a later valid advertisement, deduplicates it, and ignores events after stop", async () => {
  let callback;
  let stopped = 0;
  const found = [];
  const errors = [];
  const manager = {
    startDeviceScan: (uuids, options, listener) => {
      assert.deepEqual(Array.from(uuids), ["service-id"]);
      assert.equal(options.allowDuplicates, true);
      callback = listener;
      return Promise.resolve();
    },
    stopDeviceScan: async () => { stopped++; },
  };
  const scan = startAccessDeviceScan(manager, (device) => {
    try {
      found.push(readAdvertisedDoorBleId(device));
      return true;
    } catch (error) {
      if (error instanceof BleProtocolError) return false;
      throw error;
    }
  }, (error) => errors.push(error));
  await scan.started;
  callback(null, { id: "device", manufacturerData: null });
  const valid = Buffer.from([255, 255, 0, 0, 0, 42]).toString("base64");
  callback(null, { id: "device", manufacturerData: valid });
  callback(null, { id: "device", manufacturerData: valid });
  assert.deepEqual(found, [42]);
  const failure = new Error("scan error");
  callback(failure, null);
  assert.deepEqual(errors, [failure]);
  await scan.stop();
  callback(null, { id: "another", manufacturerData: valid });
  assert.deepEqual(found, [42]);
  assert.equal(stopped, 1);
});

test("status and challenge reads validate the door identity and challenge payload", async () => {
  const status = { version: 1, type: "device_status", device_ref: 3, door_ble_id: 42, state: "ready" };
  let challenge = { version: 1, type: "challenge", challenge: "abcdefghijklmnopqrstuv" };
  const device = {
    readCharacteristicForService: async (service, characteristic) => {
      assert.equal(service, "service-id");
      const payload = characteristic === "status-id" ? status : challenge;
      assert.ok(["status-id", "challenge-id"].includes(characteristic));
      return { value: Buffer.from(JSON.stringify(payload)).toString("base64") };
    },
  };
  assert.equal((await readDeviceStatus(device, 42)).state, "ready");
  await assert.rejects(readDeviceStatus(device, 41), /does not match/);
  assert.equal((await readFreshChallenge(device)).challenge, challenge.challenge);
  challenge = { version: 1, type: "challenge", challenge: "invalid" };
  await assert.rejects(readFreshChallenge(device), /unsupported format/);
});

test("unlock adapter waits for notification readiness and sends a request only with enough MTU", async () => {
  let listener;
  let polls = 0;
  let removed = 0;
  let request;
  let issued = 0;
  const device = {
    id: "device",
    monitorCharacteristicForService: (_service, _characteristic, callback) => {
      listener = callback;
      return { remove: () => { removed++; } };
    },
    characteristicsForService: async () => [{
      uuid: "response-id", isNotifiable: true, isNotifying: ++polls >= 2,
    }],
    writeCharacteristicWithResponseForService: async (_service, characteristic, value) => {
      assert.equal(characteristic, "request-id");
      request = JSON.parse(Buffer.from(value, "base64").toString());
      listener(null, { value: Buffer.from(JSON.stringify({
        version: 1, type: "unlock_result", request_id: request.request_id, result: "granted", reason: null,
      })).toString("base64") });
    },
  };
  const manager = { devices: async () => [{ mtu: 200 }] };
  const post = async (path, body) => {
    issued++;
    assert.equal(path, "/access/credentials");
    assert.equal(body.doorId, 42);
    assert.equal(body.deviceChallenge, "test-challenge");
    return Response.json({ decision: "GRANTED", reasonCode: "OK", credential: { blob: "A".repeat(107) } }, { status: 201 });
  };
  const timings = [];
  assert.equal((await unlockConnectedDoor(manager, device, 42, post, new AbortController().signal, undefined,
    (timing) => timings.push(timing))).kind, "granted");
  assert.equal(issued, 1);
  assert.equal(timings.length, 1);
  assert.equal(timings[0].mtu, 200);
  assert.equal(request.door_ble_id, 42);
  assert.equal(removed, 1);
  assert.ok(polls >= 2);

  const smallMtu = { devices: async () => [{ mtu: 23 }] };
  assert.equal((await unlockConnectedDoor(smallMtu, device, 42, post, new AbortController().signal, undefined,
    (timing) => timings.push(timing))).kind, "error");
  assert.equal(timings[1].mtu, 23);
  assert.equal(issued, 1);
  assert.equal(removed, 2);
});

test("a Bluetooth state event wins over a late initial state read", async () => {
  let listener;
  let resolveInitial;
  let removed = false;
  const values = [];
  const errors = [];
  const manager = {
    onStateChange: (callback, emitCurrent) => {
      assert.equal(emitCurrent, false);
      listener = callback;
      return { remove: () => { removed = true; } };
    },
    state: () => new Promise((resolve) => { resolveInitial = resolve; }),
  };
  const unsubscribe = observeBluetoothState(manager, (state) => values.push(state), (error) => errors.push(error));
  listener("PoweredOff");
  resolveInitial("PoweredOn");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(values, ["PoweredOff"]);
  unsubscribe();
  listener("PoweredOn");
  assert.deepEqual(values, ["PoweredOff"]);
  assert.deepEqual(errors, []);
  assert.equal(removed, true);
});

test("an initial Bluetooth state read failure is reported", async () => {
  const failure = new Error("state unavailable");
  const errors = [];
  const unsubscribe = observeBluetoothState({
    onStateChange: () => ({ remove() {} }),
    state: () => Promise.reject(failure),
  }, () => assert.fail("unexpected state"), (error) => errors.push(error));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(errors, [failure]);
  unsubscribe();
});
