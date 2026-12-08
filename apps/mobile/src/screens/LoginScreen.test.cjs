const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function createScreen(platform) {
  const slots = [];
  const calls = [];
  let hook = 0;
  const jsx = (type, props) => ({ type, props });
  const imports = {
    "react/jsx-runtime": { jsx, jsxs: jsx },
    react: {
      useState: (initial) => {
        const index = hook++;
        if (!(index in slots)) slots[index] = initial;
        return [slots[index], (value) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
      },
    },
    "react-native": {
      Image: "Image", KeyboardAvoidingView: "KeyboardAvoidingView", Platform: { OS: platform },
      Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", TextInput: "TextInput", View: "View",
      StyleSheet: { create: (styles) => styles },
    },
    "../auth/login": { LoginError: class LoginError extends Error {} },
    "../auth/AuthProvider": { useAuth: () => ({ signIn: async (...args) => { calls.push(args); }, sessionMessage: null }) },
    "../../assets/logo.png": 1,
  };
  const source = readFileSync(path.join(__dirname, "LoginScreen.tsx"), "utf8");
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
    const root = exports.LoginScreen();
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
  return { render, calls };
}

test("login supports keyboard avoidance and dismissal without swallowing actions", async () => {
  const screen = createScreen("ios");
  let nodes = screen.render();
  assert.equal(nodes.find((node) => node.type === "KeyboardAvoidingView").props.behavior, "padding");
  const scroll = nodes.find((node) => node.type === "ScrollView");
  assert.equal(scroll.props.keyboardShouldPersistTaps, "handled");
  assert.equal(scroll.props.keyboardDismissMode, "interactive");
  nodes.find((node) => node.props.placeholder === "you@example.com").props.onChangeText(" test@example.com ");
  nodes.find((node) => node.props.placeholder === "Enter your password").props.onChangeText("test-password");
  nodes = screen.render();
  nodes.find((node) => node.props.accessibilityLabel === "Show password").props.onPress();
  nodes = screen.render();
  assert.equal(nodes.find((node) => node.props.placeholder === "Enter your password").props.secureTextEntry, false);
  await nodes.find((node) => node.props.accessibilityLabel === "Log in").props.onPress();
  assert.deepEqual(screen.calls, [["test@example.com", "test-password"]]);
});

test("Android retains native resizing and supports drag dismissal", () => {
  const nodes = createScreen("android").render();
  assert.equal(nodes.find((node) => node.type === "KeyboardAvoidingView").props.behavior, undefined);
  assert.equal(nodes.find((node) => node.type === "ScrollView").props.keyboardDismissMode, "on-drag");
});
