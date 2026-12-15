const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function createScreen(platform) {
  const slots = [];
  const announcements = [];
  const feedback = [];
  let hook = 0;
  let focused = true;
  let appStateListener;
  let unlockState = null;
  let unlockBusy = false;
  let connection = { status: "connected", door: { doorBleId: 1 }, error: null };
  const setConnection = () => {};
  const playFeedback = (value) => feedback.push(value);
  const jsx = (type, props) => ({ type, props });
  const imports = {
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "@react-navigation/native": { useIsFocused: () => focused },
    react: {
      useState: (initial) => {
        const index = hook++;
        if (!(index in slots)) slots[index] = initial;
        return [slots[index], (value) => { slots[index] = value; }];
      },
      useRef: (initial) => {
        const index = hook++;
        return slots[index] ?? (slots[index] = { current: initial });
      },
      useEffect: (effect, dependencies) => {
        const index = hook++;
        const previous = slots[index];
        if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
          previous?.cleanup?.();
          slots[index] = { dependencies, cleanup: effect() };
        }
      },
    },
    "react-native": {
      AccessibilityInfo: { announceForAccessibility: (message) => announcements.push(message) },
      AppState: { currentState: "active", addEventListener: (_event, callback) => {
        appStateListener = callback;
        return { remove() {} };
      } },
      Platform: { OS: platform },
      ActivityIndicator: "ActivityIndicator", Pressable: "Pressable", ScrollView: "ScrollView",
      StyleSheet: { create: (styles) => styles }, Text: "Text", View: "View",
    },
    "react-native-ble-plx": { State: { PoweredOn: "on" } },
    "../ble/useDoorDiscovery": { useDoorDiscovery: () => ({
      bluetoothState: "on", bluetoothError: null,
      discovery: { status: "complete", doors: [], error: null },
      connection,
      unlockEnabled: true, unlockState, unlockBusy,
    }) },
    "../components/ProgressIndicator": { ProgressIndicator: "ProgressIndicator" },
    "../components/MobileFeedbackProvider": { useMobileFeedback: () => ({ setConnection, playFeedback }) },
  };
  const source = readFileSync(path.join(__dirname, "HomeScreen.tsx"), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports,
    require: (name) => {
      if (!(name in imports)) throw new Error(`Unexpected dependency: ${name}`);
      return imports[name];
    },
  });
  const render = () => {
    hook = 0;
    return exports.HomeScreen({ navigation: {}, route: { params: { user: { fullName: "Test", email: "test@example.com" } } } });
  };
  return {
    announcements, feedback, render, exports,
    setConnectionState: (value) => { connection = value; },
    setOutcome: (outcome) => { unlockState = outcome; },
    setBusy: (value) => { unlockBusy = value; },
    setFocused: (value) => { focused = value; },
    setAppState: (value) => appStateListener(value),
  };
}

test("iOS announces each terminal outcome with its title and detail, not progress", () => {
  const screen = createScreen("ios");
  screen.render();
  screen.setOutcome({ kind: "working", message: "Request in progress." });
  screen.render();
  assert.deepEqual(screen.announcements, []);
  for (const [kind, title] of [
    ["granted", "Device reported unlock"], ["denied", "Access denied"],
    ["error", "Unlock unavailable"], ["unknown", "Outcome unknown"], ["offline", "Connection needed"],
  ]) {
    screen.setOutcome({ kind, message: "Check the door before trying again." });
    screen.render();
    screen.render();
    assert.equal(screen.announcements.at(-1), `${title}. Check the door before trying again.`);
  }
  assert.equal(screen.announcements.length, 5);
  screen.setOutcome({ kind: "unknown", message: "Check the door before trying again." });
  screen.render();
  assert.equal(screen.announcements.length, 6);
});

test("reports connection transitions and gives feedback only while Home is active", () => {
  const screen = createScreen("ios");
  screen.setConnectionState({ status: "connecting", door: { doorBleId: 1 }, error: null });
  screen.render();
  screen.setConnectionState({ status: "connected", door: { doorBleId: 1 }, error: null });
  screen.render();
  assert.deepEqual(screen.feedback, ["success"]);
  screen.setFocused(false);
  screen.setConnectionState({ status: "disconnecting", door: { doorBleId: 1 }, error: null });
  screen.render();
  screen.setConnectionState({ status: "cleanup-error", door: { doorBleId: 1 }, error: "Disconnect failed" });
  screen.render();
  assert.deepEqual(screen.feedback, ["success"]);
});

test("gives one haptic for each unlock attempt, including an uncertain write", () => {
  const screen = createScreen("ios");
  screen.render();
  screen.setOutcome({ kind: "working", message: "Working" });
  screen.render();
  screen.setOutcome({ kind: "unknown", message: "Waiting for write" });
  screen.render();
  screen.setOutcome({ kind: "unknown", message: "Check the door" });
  screen.render();
  assert.deepEqual(screen.feedback, ["warning"]);
  screen.setOutcome({ kind: "working", message: "Working" });
  screen.render();
  screen.setOutcome({ kind: "granted", message: "Reported" });
  screen.render();
  assert.deepEqual(screen.feedback, ["warning", "success"]);
});

test("defers iOS announcements until the screen is focused and foregrounded", () => {
  const screen = createScreen("ios");
  screen.render();
  screen.setFocused(false);
  screen.setAppState("background");
  screen.setOutcome({ kind: "unknown", message: "Check the door." });
  screen.render();
  assert.deepEqual(screen.announcements, []);
  screen.setFocused(true);
  screen.render();
  assert.deepEqual(screen.announcements, []);
  screen.setAppState("active");
  screen.render();
  assert.deepEqual(screen.announcements, ["Outcome unknown. Check the door."]);
  screen.setFocused(false);
  screen.render();
  screen.setFocused(true);
  screen.render();
  assert.equal(screen.announcements.length, 1);
});

test("does not issue explicit announcements on Android", () => {
  const screen = createScreen("android");
  screen.setOutcome({ kind: "unknown", message: "Check the door." });
  screen.render();
  assert.deepEqual(screen.announcements, []);
});

test("keeps the unlock button disabled when the outcome is unknown but the write is pending", () => {
  const screen = createScreen("ios");
  screen.setOutcome({ kind: "unknown", message: "Check the door." });
  screen.setBusy(true);
  const tree = screen.render();
  const elements = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "Pressable") elements.push(node);
    const children = node.props?.children;
    (Array.isArray(children) ? children : [children]).forEach(visit);
  };
  visit(tree);
  const button = elements.find((element) => element.props.children?.props?.children === "Request in progress");
  assert.ok(button);
  assert.equal(button.props.disabled, true);
  assert.equal(button.props.accessibilityState.disabled, true);
});

test("shows no bench notice when unlock is enabled", () => {
  const screen = createScreen("ios");
  const text = JSON.stringify(screen.render());
  assert.ok(!text.includes("Bench testing only"));
  assert.ok(!text.includes("not available"));
});

// SW-T42: the bench screen shows the last unlock's timing so a tester can record it.
test("shows the unlock timing line under the outcome", () => {
  const screen = createScreen("ios");
  const measurement = {
    outcome: "granted", totalMs: 640, notifyReadyMs: 40, statusMs: 60, challengeMs: 50, credentialMs: 120,
    credentialAttempts: 1, resultMs: 370, connectMs: 900,
  };
  assert.equal(screen.exports.timingText(measurement),
    "Timing: end-to-end 1540 ms = connect 900 ms + unlock 640 ms (key 120 ms, door 370 ms).");
  assert.equal(screen.exports.timingText({ ...measurement, credentialAttempts: 2, resultMs: null, connectMs: null }),
    "Timing: end-to-end n/a = connect n/a + unlock 640 ms (key 120 ms, 2 tries, door n/a).");
  assert.equal(screen.exports.timingText({ ...measurement, mtu: 256 }),
    "Timing: end-to-end 1540 ms = connect 900 ms + unlock 640 ms (key 120 ms, door 370 ms, MTU 256).");
  screen.setOutcome({ kind: "granted", message: "Reported", measurement });
  const text = JSON.stringify(screen.render());
  assert.ok(text.includes("Timing: end-to-end 1540 ms"));
  screen.setOutcome({ kind: "granted", message: "Reported" });
  assert.ok(!JSON.stringify(screen.render()).includes("Timing:"));
});
