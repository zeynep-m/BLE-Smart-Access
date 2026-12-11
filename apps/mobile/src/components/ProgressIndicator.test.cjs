const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function fixture() {
  let state;
  let listener;
  let finishInitial;
  let removed = false;
  const effects = [];
  const initial = new Promise((resolve) => { finishInitial = resolve; });
  const jsx = (type, props) => ({ type, props });
  const imports = {
    "react/jsx-runtime": { jsx, jsxs: jsx },
    react: {
      useState: (value) => [state ?? value, (next) => { state = next; }],
      useEffect: (effect) => effects.push(effect),
    },
    "react-native": {
      AccessibilityInfo: {
        isReduceMotionEnabled: () => initial,
        addEventListener: (_event, callback) => {
          listener = callback;
          return { remove: () => { removed = true; } };
        },
      },
      ActivityIndicator: "ActivityIndicator",
      View: "View",
    },
  };
  const source = readFileSync(path.join(__dirname, "ProgressIndicator.tsx"), "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(javascript, {
    exports, console,
    require: (name) => {
      if (!(name in imports)) throw Error(`Unexpected dependency: ${name}`);
      return imports[name];
    },
  });
  const render = () => exports.ProgressIndicator({ label: "Loading" });
  const first = render();
  const cleanup = effects[0]();
  return { first, render, finishInitial, change: (value) => listener(value), cleanup, isRemoved: () => removed };
}

test("follows the system Reduce Motion setting and updates when it changes", async () => {
  const f = fixture();
  assert.equal(f.first.type, "View");
  f.finishInitial(false);
  await Promise.resolve();
  assert.equal(f.render().type, "ActivityIndicator");
  f.change(true);
  const staticIndicator = f.render();
  assert.equal(staticIndicator.type, "View");
  assert.equal(staticIndicator.props.accessible, true);
  assert.equal(staticIndicator.props.accessibilityRole, "progressbar");
  assert.equal(staticIndicator.props.accessibilityLabel, "Loading");
  assert.equal(staticIndicator.props.accessibilityState.busy, true);
  f.cleanup();
  assert.equal(f.isRemoved(), true);
});

test("a late initial value cannot override a newer system setting", async () => {
  const f = fixture();
  f.change(true);
  f.finishInitial(false);
  await Promise.resolve();
  assert.equal(f.render().type, "View");
  f.cleanup();
});
