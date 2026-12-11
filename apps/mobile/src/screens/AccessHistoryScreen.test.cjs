const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");
const history = require("./access-history.ts");

test("loads pages, filters loaded results, and retains denied-event help", async () => {
  const slots = [];
  let hook = 0;
  let focus;
  const calls = [];
  const routes = [];
  const jsx = (type, props) => ({ type, props });
  const record = (id, decision, source) => ({
    id, decision, source, doorId: "door", doorName: "Entrance",
    occurredAt: "2026-01-01T10:00:00Z", receivedAt: "2026-01-01T10:00:00Z",
    timeSource: source === "issuance" ? "server_clock" : "device_uptime",
    reasonCode: decision === "GRANTED" ? "OK" : "NO_PERMISSION",
  });
  const get = async (url) => {
    calls.push(url);
    return Response.json(url.includes("cursor=")
      ? { data: [record("evt-1", "DENIED", "device")], page: { nextCursor: null } }
      : { data: [record("dec-1", "GRANTED", "issuance")], page: { nextCursor: "next" } });
  };
  const imports = {
    "react/jsx-runtime": { jsx, jsxs: jsx },
    react: {
      useState: (initial) => {
        const index = hook++;
        if (!(index in slots)) slots[index] = initial;
        return [slots[index], (value) => {
          slots[index] = typeof value === "function" ? value(slots[index]) : value;
        }];
      },
      useRef: (initial) => {
        const index = hook++;
        if (!(index in slots)) slots[index] = { current: initial };
        return slots[index];
      },
      useCallback: (callback) => callback,
    },
    "@react-navigation/native": { useFocusEffect: (callback) => { focus = callback; } },
    "react-native": {
      ActivityIndicator: "ActivityIndicator", Pressable: "Pressable", ScrollView: "ScrollView",
      StyleSheet: { create: (styles) => styles }, Text: "Text", View: "View",
    },
    "../auth/AuthProvider": { useAuth: () => ({ authenticatedGet: get }) },
    "../components/ProgressIndicator": { ProgressIndicator: "ProgressIndicator" },
    "./access-history": history,
  };
  const source = readFileSync(path.join(__dirname, "AccessHistoryScreen.tsx"), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports,
    AbortController,
    require: (name) => {
      if (!(name in imports)) throw new Error(`Unexpected dependency: ${name}`);
      return imports[name];
    },
  });
  const render = () => {
    hook = 0;
    const root = exports.AccessHistoryScreen({ navigation: { navigate: (name) => routes.push(name) } });
    const nodes = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== "object") return;
      nodes.push(node);
      visit(node.props.children);
    }
    visit(root);
    return nodes;
  };
  const button = (nodes, label) => nodes.find((node) =>
    node.type === "Pressable" && node.props.children?.props?.children === label);
  render();
  const cleanup = focus();
  let nodes = render();
  assert.ok(nodes.some((node) => node.type === "ProgressIndicator" && node.props.label === "Loading access history"));
  assert.ok(nodes.some((node) => node.type === "Text" && node.props.children === "Loading access history..."));
  await new Promise((resolve) => setImmediate(resolve));
  nodes = render();
  assert.equal(nodes.some((node) => node.props.children === "Loading access history..."), false);
  assert.ok(nodes.some((node) => node.props.children === "Credential decision"));
  button(nodes, "Denied").props.onPress();
  nodes = render();
  assert.ok(nodes.some((node) => node.props.children === "No matching records loaded."));
  button(nodes, "Load more").props.onPress();
  nodes = render();
  assert.ok(nodes.some((node) => node.props.children === "Loading access history..."));
  await new Promise((resolve) => setImmediate(resolve));
  nodes = render();
  assert.ok(nodes.some((node) => node.props.children === "Door event"));
  nodes.find((node) => node.props.accessibilityLabel?.startsWith("Door event")).props.onPress();
  nodes = render();
  button(nodes, "Get help").props.onPress();
  assert.deepEqual(routes, ["Help"]);
  assert.deepEqual(calls, ["/me/access-logs", "/me/access-logs?cursor=next"]);
  cleanup();
});
