const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function fixture(initial = null) {
  const slots = [];
  const effects = [];
  const played = [];
  const warnings = [];
  let hook = 0;
  let stored = initial;
  let loadError = false;
  let saveError = false;
  let hapticError = false;
  const react = {
    createContext: () => ({ Provider: "Provider" }),
    useContext: () => null,
    useCallback: (callback) => callback,
    useMemo: (callback) => callback(),
    useState: (initialState) => {
      const index = hook++;
      if (!(index in slots)) slots[index] = initialState;
      return [slots[index], (value) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useEffect: (effect, dependencies) => {
      const index = hook++;
      const previous = slots[index];
      if (!previous || dependencies.some((value, i) => value !== previous.dependencies[i])) {
        previous?.cleanup?.();
        effects.push(() => { slots[index] = { dependencies, cleanup: effect() }; });
      }
    },
  };
  const imports = {
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }) },
    react,
    "expo-secure-store": {
      getItemAsync: async () => { if (loadError) throw Error("load"); return stored; },
      setItemAsync: async (_key, value) => { if (saveError) throw Error("save"); stored = value; },
    },
    "expo-haptics": {
      NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
      notificationAsync: async (value) => { if (hapticError) throw Error("haptic"); played.push(value); },
    },
  };
  const source = readFileSync(path.join(__dirname, "MobileFeedbackProvider.tsx"), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports, console: { warn: (...args) => warnings.push(args) },
    require: (name) => {
      if (!(name in imports)) throw Error(`Unexpected dependency: ${name}`);
      return imports[name];
    },
  });
  return {
    render() {
      hook = 0;
      const value = exports.MobileFeedbackProvider({ children: null }).props.value;
      while (effects.length) effects.shift()();
      return value;
    },
    played, warnings,
    getStored: () => stored,
    setLoadError: (value) => { loadError = value; },
    setSaveError: (value) => { saveError = value; },
    setHapticError: (value) => { hapticError = value; },
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("loads an opt-in preference, persists changes and plays the selected feedback", async () => {
  const f = fixture();
  f.render();
  await tick();
  let state = f.render();
  assert.equal(state.hapticsReady, true);
  assert.equal(state.hapticsEnabled, false);
  state.playFeedback("success");
  assert.deepEqual(f.played, []);
  await state.setHapticsEnabled(true);
  state = f.render();
  assert.equal(f.getStored(), "true");
  assert.equal(state.hapticsEnabled, true);
  state.playFeedback("success");
  state.playFeedback("warning");
  state.playFeedback("error");
  await tick();
  assert.deepEqual(f.played, ["success", "warning", "error"]);
  const restored = fixture(f.getStored());
  restored.render();
  await tick();
  assert.equal(restored.render().hapticsEnabled, true);
});

test("surfaces preference and haptic failures without claiming changes succeeded", async () => {
  const f = fixture("true");
  f.setLoadError(true);
  f.render();
  await tick();
  let state = f.render();
  assert.equal(state.hapticsReady, false);
  assert.match(state.hapticsError, /load/i);
  f.setLoadError(false);
  state.reloadHaptics();
  f.render();
  await tick();
  state = f.render();
  assert.equal(state.hapticsEnabled, true);
  f.setSaveError(true);
  await state.setHapticsEnabled(false);
  state = f.render();
  assert.equal(state.hapticsEnabled, true);
  assert.equal(f.getStored(), "true");
  assert.match(state.hapticsError, /save/i);
  f.setHapticError(true);
  state.playFeedback("error");
  await tick();
  assert.match(f.render().hapticsError, /unavailable/i);
  assert.equal(f.warnings.length, 3);
});
