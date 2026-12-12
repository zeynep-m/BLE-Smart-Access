const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function unlockEnabled(platform, flag) {
  const source = readFileSync(path.join(__dirname, "useDoorDiscovery.ts"), "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  const imports = {
    "@react-navigation/native": { useIsFocused: () => true, useFocusEffect: () => {} },
    react: {
      useCallback: (callback) => callback,
      useEffect: () => {},
      useRef: (initial) => ({ current: initial }),
      useState: (initial) => [initial, () => {}],
    },
    "react-native": { AppState: { currentState: "active" }, Platform: { OS: platform } },
    "react-native-ble-plx": { State: { Unknown: "unknown" } },
    "../auth/AuthProvider": { useAuth: () => ({ authenticatedPost: () => {}, getSessionSignal: () => {} }) },
    "./connection": {},
    "./discovery": {},
    "./doorConnection": {},
    "./identity": {},
    "./permissions": {},
    "./scanner": {},
    "./unlockAdapter": {},
  };
  vm.runInNewContext(javascript, {
    exports,
    process: { env: { EXPO_PUBLIC_ENABLE_BENCH_UNLOCK: flag } },
    require: (name) => {
      if (!(name in imports)) throw Error(`Unexpected dependency: ${name}`);
      return imports[name];
    },
  });
  return exports.useDoorDiscovery().unlockEnabled;
}

test("unlock is enabled only with the explicit iOS bench-test flag", () => {
  assert.equal(unlockEnabled("ios", undefined), false);
  assert.equal(unlockEnabled("ios", "false"), false);
  assert.equal(unlockEnabled("android", "true"), false);
  assert.equal(unlockEnabled("ios", "true"), true);
});

test("a new connection clears the previous result without hiding an interrupted attempt", async () => {
  const source = readFileSync(path.join(__dirname, "useDoorDiscovery.ts"), "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  const hooks = [];
  const effects = [];
  const connections = [];
  const sharedConnection = [];
  let hookIndex = 0;
  let firstRender = true;
  let resolveUnlock;
  let reportPendingWrite;
  const session = new AbortController();
  const react = {
    useCallback: (callback) => callback,
    useEffect: (effect) => { if (firstRender) effects.push(effect); },
    useRef: (initial) => {
      const index = hookIndex++;
      return hooks[index] ?? (hooks[index] = { current: initial });
    },
    useState: (initial) => {
      const index = hookIndex++;
      if (!(index in hooks)) hooks[index] = initial;
      return [hooks[index], (value) => { hooks[index] = value; }];
    },
  };
  const imports = {
    "@react-navigation/native": { useIsFocused: () => true, useFocusEffect: () => {} },
    react,
    "react-native": {
      AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
      Platform: { OS: "ios" },
    },
    "react-native-ble-plx": {
      State: { Unknown: "unknown", PoweredOn: "on" },
      BleManager: class { destroy() {} },
    },
    "../auth/AuthProvider": { useAuth: () => ({ authenticatedPost() {}, getSessionSignal: () => session.signal }) },
    "./connection": {},
    "./discovery": { createDiscoveryController: () => ({ start() {}, pause: async () => true, dispose: async () => {} }) },
    "./doorConnection": { createDoorConnectionController: ({ onChange }) => ({
      connect: (door) => {
        connections.push(door);
        onChange({ status: "connected", door, error: null });
      },
      disconnect: async () => onChange({ status: "idle", door: null, error: null }),
      dispose: async () => {},
      unlock: (_signal, onPendingWrite) => new Promise((resolve) => {
        resolveUnlock = resolve;
        reportPendingWrite = onPendingWrite;
      }),
    }) },
    "./identity": {},
    "./permissions": {
      isBluetoothReady: (state) => state === "on",
      observeBluetoothState: (_manager, onChange) => { onChange("on"); return () => {}; },
    },
    "./scanner": {},
    "./unlockAdapter": {},
  };
  vm.runInNewContext(javascript, {
    exports,
    process: { env: { EXPO_PUBLIC_ENABLE_BENCH_UNLOCK: "true" } },
    require: (name) => {
      if (!(name in imports)) throw Error(`Unexpected dependency: ${name}`);
      return imports[name];
    },
  });
  const render = () => {
    hookIndex = 0;
    const result = exports.useDoorDiscovery((state) => sharedConnection.push(state));
    if (firstRender) {
      firstRender = false;
      effects.forEach((effect) => effect());
    }
    return result;
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const doorA = { deviceId: "a", doorBleId: 1, name: null };
  const doorB = { deviceId: "b", doorBleId: 2, name: null };

  render();
  await tick();
  render().connectDoor(doorA);
  assert.equal(sharedConnection.at(-1).status, "connected");
  render().unlockDoor();
  resolveUnlock({ kind: "granted", message: "Device reported unlock." });
  await tick();
  assert.equal(render().unlockState.kind, "granted");
  render().connectDoor(doorB);
  assert.equal(render().unlockState.kind, "granted");
  render().disconnectDoor();
  assert.equal(sharedConnection.at(-1).status, "idle");
  render().connectDoor(doorB);
  assert.equal(render().unlockState, null);

  render().unlockDoor();
  reportPendingWrite({ kind: "unknown", message: "Check the door." });
  assert.equal(render().unlockState.kind, "unknown");
  assert.match(render().unlockState.message, /waiting for the bluetooth write/i);
  assert.equal(render().unlockBusy, true);
  render().disconnectDoor();
  render().connectDoor(doorA);
  assert.equal(connections.length, 2);
  resolveUnlock({ kind: "unknown", message: "Check the door." });
  await tick();
  assert.equal(render().unlockState.kind, "unknown");
  assert.equal(render().unlockBusy, false);
  render().connectDoor(doorA);
  assert.equal(connections.length, 3);
  assert.equal(render().unlockState, null);

  const repeatedOutcome = { kind: "unknown", message: "Check the door." };
  render().unlockDoor();
  resolveUnlock(repeatedOutcome);
  await tick();
  const firstOutcome = render().unlockState;
  assert.equal(firstOutcome.message, repeatedOutcome.message);
  render().unlockDoor();
  resolveUnlock(repeatedOutcome);
  await tick();
  const secondOutcome = render().unlockState;
  assert.equal(secondOutcome.message, firstOutcome.message);
  assert.notStrictEqual(secondOutcome, firstOutcome);
});

for (const fails of [false, true]) test(`a new Bluetooth manager reports ${fails ? "failed" : "pending"} previous cleanup accurately`, async () => {
  const source = readFileSync(path.join(__dirname, "useDoorDiscovery.ts"), "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  const events = [];
  const sharedConnection = [];
  let releaseCleanup;
  let rejectCleanup;
  const cleanup = new Promise((resolve, reject) => { releaseCleanup = resolve; rejectCleanup = reject; });
  let react;
  const reactProxy = {
    useCallback: (...args) => react.useCallback(...args),
    useEffect: (...args) => react.useEffect(...args),
    useRef: (...args) => react.useRef(...args),
    useState: (...args) => react.useState(...args),
  };
  const imports = {
    "@react-navigation/native": { useIsFocused: () => true, useFocusEffect: () => {} },
    "react-native": {
      AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
      Platform: { OS: "ios" },
    },
    "react-native-ble-plx": {
      State: { Unknown: "unknown" },
      BleManager: class {
        constructor() { events.push("create"); }
        destroy() { events.push("destroy"); }
      },
    },
    "../auth/AuthProvider": { useAuth: () => ({ authenticatedPost() {}, getSessionSignal() {} }) },
    "./connection": {},
    "./discovery": { createDiscoveryController: () => ({ dispose: async () => {} }) },
    "./doorConnection": { createDoorConnectionController: () => ({ dispose: () => cleanup }) },
    "./identity": {},
    "./permissions": { isBluetoothReady: () => false, observeBluetoothState: () => () => {} },
    "./scanner": {},
    "./unlockAdapter": {},
  };
  vm.runInNewContext(javascript, {
    exports,
    console: { warn() {} },
    process: { env: {} },
    require: (name) => name === "react" ? reactProxy : imports[name],
  });
  const mount = () => {
    const effects = [];
    const states = [];
    react = {
      useCallback: (callback) => callback,
      useEffect: (effect) => effects.push(effect),
      useRef: (initial) => ({ current: initial }),
      useState: (initial) => {
        const index = states.length;
        states.push(initial);
        return [initial, (value) => { states[index] = value; }];
      },
    };
    exports.useDoorDiscovery((state) => sharedConnection.push(state));
    const cleanups = effects.map((effect) => effect());
    return { states, unmount: () => cleanups.forEach((stop) => stop?.()) };
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const first = mount();
  await tick();
  assert.deepEqual(events, ["create"]);
  first.unmount();
  const second = mount();
  await tick();
  assert.deepEqual(events, ["create"]);
  assert.ok(second.states.some((value) => typeof value === "string" && value.includes("Waiting for Bluetooth cleanup")));
  assert.equal(sharedConnection.at(-1).status, "disconnecting");
  if (fails) rejectCleanup(new Error("cleanup failed"));
  else releaseCleanup();
  await tick();
  if (fails) {
    assert.deepEqual(events, ["create"]);
    assert.equal(sharedConnection.at(-1).status, "cleanup-error");
    assert.match(sharedConnection.at(-1).error, /could not be confirmed/i);
  } else {
    assert.deepEqual(events, ["create", "destroy", "create"]);
    assert.equal(sharedConnection.at(-1).status, "idle");
  }
  second.unmount();
  await tick();
});
