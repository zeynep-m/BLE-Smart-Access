const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function renderSettings() {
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

test("unfinished settings are disabled and identified as unavailable", () => {
  const { all } = renderSettings();
  const switches = all.filter((element) => element.type === "Switch");
  assert.deepEqual(switches.map((element) => element.props.accessibilityLabel), [
    "Haptics",
  ]);
  for (const { props } of switches) {
    assert.equal(props.disabled, true);
    assert.equal(props.value, false);
    assert.equal(props.accessibilityHint, "Not available yet.");
  }
  assert.equal(all.some((element) => element.props.accessibilityLabel === "Contact administrator"), false);
  assert.equal(all.some((element) => element.props.accessibilityLabel === "Open near a door"), false);
  assert.equal(all.some((element) => element.props.accessibilityLabel === "Biometric unlock"), false);
  assert.equal(all.some((element) => element.props.accessibilityLabel === "Access notifications"), false);
  assert.ok(all.some((element) => element.props.children === "Follows your phone's accessibility settings."));
  assert.ok(all.some((element) => element.props.children === "Connection status is not available here yet."));
});

test("help and logout remain available", async () => {
  const { all, calls } = renderSettings();
  all.find((element) => element.props.accessibilityLabel === "Open help").props.onPress();
  const logout = all.find((element) => element.type === "Pressable" && element.props.children?.props?.children === "Log out");
  await logout.props.onPress();
  assert.deepEqual(calls, ["Help", "signOut"]);
});
