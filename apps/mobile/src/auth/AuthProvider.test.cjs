const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function provider({ logout = async () => {}, fetch = async () => new Response(null, { status: 201 }) } = {}) {
  const source = readFileSync(path.join(__dirname, "AuthProvider.tsx"), "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  const requests = {
    invalidate() {},
    exclusive: (operation) => operation(),
    request: (send) => send("access-token"),
  };
  const imports = {
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }) },
    react: {
      createContext: () => ({ Provider: "Provider" }),
      useCallback: (callback) => callback,
      useContext: () => null,
      useEffect: () => {},
      useRef: (initial) => ({ current: initial }),
      useState: (initial) => [initial, () => {}],
    },
    "./login": {
      AuthApiError: class extends Error {},
      LoginError: class extends Error {},
      login: async () => ({}),
      logout,
      refreshAuthSession: async () => ({}),
      getApiBaseUrl: () => "https://example.test/api/v1",
    },
    "./session": { createSessionManager: () => ({ refresh: async () => ({}) }) },
    "./authenticated-request": { createAuthenticatedRequests: () => requests },
    "./token-storage": {
      getAuthTokens: async () => ({ accessToken: "token", refreshToken: "refresh" }),
      clearAuthTokens: async () => {},
      clearRefreshInProgress: async () => {},
      isRefreshInProgress: async () => false,
      markRefreshInProgress: async () => {},
      saveAuthTokens: async () => {},
    },
  };
  vm.runInNewContext(javascript, {
    exports, AbortController, fetch,
    require: (name) => {
      if (!(name in imports)) throw Error(`Unexpected dependency: ${name}`);
      return imports[name];
    },
  });
  return exports.AuthProvider({ children: null }).props.value;
}

test("logout aborts session-bound work immediately, before server logout completes", async () => {
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  const auth = provider({ logout: () => wait });
  const signal = auth.getSessionSignal();
  const logout = auth.signOut();
  assert.equal(signal.aborted, true);
  release();
  await logout;
  assert.equal(auth.getSessionSignal().aborted, true);
});

test("a failed logout keeps the old signal cancelled and permits a later session operation", async () => {
  const auth = provider({ logout: async () => { throw Error("offline"); } });
  const old = auth.getSessionSignal();
  await assert.rejects(auth.signOut(), /offline/);
  assert.equal(old.aborted, true);
  assert.equal(auth.getSessionSignal().aborted, false);
});

test("authenticated POST sends JSON through the session request coordinator", async () => {
  let request;
  const auth = provider({ fetch: async (url, options) => {
    request = { url, options };
    return new Response(null, { status: 201 });
  } });
  const signal = new AbortController().signal;
  assert.equal((await auth.authenticatedPost("/access/credentials", { doorId: 7 }, signal)).status, 201);
  assert.equal(request.url, "https://example.test/api/v1/access/credentials");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.headers.Authorization, "Bearer access-token");
  assert.equal(request.options.headers["Content-Type"], "application/json");
  assert.equal(request.options.body, '{"doorId":7}');
  assert.equal(request.options.signal, signal);
});
