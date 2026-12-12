const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function renderSettings(feedback = {}) {
  const calls = [];
  const elements = {};
  const jsx = (type, props) => ({ type, props });
  const source = readFileSync(path.join(__dirname, "SettingsScreen.tsx"), "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const imports = {
    "react/jsx-runtime": { jsx, jsxs: jsx },
    react: { useState: (initial) => [initial, () => {}] },
    "react-native": {
      Pressable: "Pressable",
      ScrollView: "ScrollView",
      StyleSheet: { create: (styles) => styles },
      Switch: "Switch",
      Text: "Text",
      View: "View",
    },
    "../auth/AuthProvider": {
      useAuth: () => ({
        user: { fullName: "Test User", email: "test@example.com", role: "user" },
        signOut: async () => { calls.push("signOut"); },
      }),
    },
    "../components/MobileFeedbackProvider": {
      useMobileFeedback: () => ({
        connection: { status: "idle", error: null },
        hapticsEnabled: false,
        hapticsReady: true,
        hapticsError: null,
        reloadHaptics: () => calls.push("reload"),
        setHapticsEnabled: async (value) => calls.push(value),
        ...feedback,
      }),
    },
  };
  vm.runInNewContext(javascript, {
    exports: elements,
    require: (name) => {
      if (!(name in imports)) throw new Error(`Unexpected dependency: ${name}`);
      return imports[name];
    },
  });
  const root = elements.SettingsScreen({
    navigation: { navigate: (screen) => calls.push(screen) },
  });
  const all = [];
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    all.push(node);
    visit(node.props.children);
  }
  visit(root);
  return { all, calls };
}

test("settings exposes the saved haptics preference and actual connection status", async () => {
  const { all } = renderSettings();
  const haptics = all.find((element) => element.type === "Switch");
  assert.equal(haptics.props.accessibilityLabel, "Haptics");
  assert.equal(haptics.props.disabled, false);
  assert.equal(haptics.props.value, false);
  assert.equal(all.some((element) => element.props.accessibilityLabel === "Contact administrator"), false);
  assert.equal(all.some((element) => element.props.accessibilityLabel === "Open near a door"), false);
  assert.equal(all.some((element) => element.props.accessibilityLabel === "Biometric unlock"), false);
  assert.equal(all.some((element) => element.props.accessibilityLabel === "Access notifications"), false);
  assert.ok(all.some((element) => element.props.children === "Follows your phone's accessibility settings."));
  assert.ok(all.some((element) => element.props.children === "Not connected. Opening Settings disconnects the door."));
});

test("reports disconnect progress and cleanup errors without claiming disconnection", () => {
  const unknown = renderSettings({ connection: { status: "unknown", error: null } });
  assert.ok(unknown.all.some((element) => element.props.children === "Checking Bluetooth connection…"));
  const pending = renderSettings({ connection: { status: "disconnecting", error: null } });
  assert.ok(pending.all.some((element) => element.props.children === "Disconnecting…"));
  const failed = renderSettings({ connection: { status: "cleanup-error", error: "Bluetooth disconnection failed. Retry disconnecting before scanning." } });
  assert.ok(failed.all.some((element) => element.props.children === "Bluetooth disconnection failed. Retry disconnecting before scanning."));
  assert.equal(failed.all.some((element) => typeof element.props.children === "string" && element.props.children.startsWith("Not connected.")), false);
});

test("allows changing haptics and retrying an unavailable preference", async () => {
  const ready = renderSettings();
  await ready.all.find((element) => element.type === "Switch").props.onValueChange(true);
  assert.deepEqual(ready.calls, [true]);
  const failed = renderSettings({ hapticsReady: false, hapticsError: "Could not load haptics preference. Try again." });
  assert.equal(failed.all.find((element) => element.type === "Switch").props.disabled, true);
  failed.all.find((element) => element.props.children?.props?.children === "Retry loading haptics preference").props.onPress();
  assert.deepEqual(failed.calls, ["reload"]);
});

test("help and logout remain available", async () => {
  const { all, calls } = renderSettings();
  all.find((element) => element.props.accessibilityLabel === "Open help").props.onPress();
  const logout = all.find((element) => element.type === "Pressable" && element.props.children?.props?.children === "Log out");
  await logout.props.onPress();
  assert.deepEqual(calls, ["Help", "signOut"]);
});
