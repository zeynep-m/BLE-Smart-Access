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
  }, { filename });
  return exports;
}

const constants = { ACCESS_SERVICE_UUID: "service-id" };
const { startAccessDeviceScan } = loadAdapter("scanner.ts", { "./constants": constants });
const { readAdvertisedDoorBleId, BleProtocolError } = loadAdapter("identity.ts", { "./constants": constants });
const { observeBluetoothState } = loadAdapter("permissions.ts", {
  "react-native-ble-plx": { State: { PoweredOn: "PoweredOn" } },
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
