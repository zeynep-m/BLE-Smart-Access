const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createSessionManager } = require("./session.ts");

function fixture() {
  const state = {
    tokens: { accessToken: "old-access", refreshToken: "old-refresh" },
    inProgress: false,
    refreshCalls: 0,
    saveCalls: 0,
    clearCalls: 0,
  };
  const deps = {
    getTokens: async () => state.tokens,
    saveTokens: async (tokens) => {
      state.saveCalls++;
      state.tokens = { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
    },
    clearTokens: async () => {
      state.clearCalls++;
      state.tokens = null;
      state.inProgress = false;
    },
    isRefreshInProgress: async () => state.inProgress,
    markRefreshInProgress: async () => { state.inProgress = true; },
    clearRefreshInProgress: async () => { state.inProgress = false; },
    refresh: async () => {
      state.refreshCalls++;
      return { accessToken: "new-access", refreshToken: "new-refresh", user: "member" };
    },
    isInvalidRefresh: (error) => error?.message === "invalid",
  };
  return { state, deps };
}

test("concurrent restores share one refresh and save the rotated tokens", async () => {
  const { state, deps } = fixture();
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  const originalRefresh = deps.refresh;
  deps.refresh = async (token) => {
    await wait;
    return originalRefresh(token);
  };
  const manager = createSessionManager(deps);
  const first = manager.restore();
  const second = manager.restore();
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.kind, "authenticated");
  assert.equal(b.kind, "authenticated");
  assert.equal(state.refreshCalls, 1);
  assert.equal(state.saveCalls, 1);
  assert.deepEqual(state.tokens, { accessToken: "new-access", refreshToken: "new-refresh" });
  assert.equal(state.inProgress, false);
});

test("an interrupted refresh clears the session instead of replaying the token", async () => {
  const { state, deps } = fixture();
  deps.refresh = async () => {
    state.refreshCalls++;
    throw new Error("response lost");
  };
  const manager = createSessionManager(deps);
  const result = await manager.restore();
  assert.equal(result.kind, "signed-out");
  assert.match(result.message, /sign in again/i);
  assert.equal(state.tokens, null);
  assert.equal((await manager.restore()).kind, "signed-out");
  assert.equal(state.refreshCalls, 1);
});

test("an unfinished refresh from an earlier app run is never replayed", async () => {
  const { state, deps } = fixture();
  state.inProgress = true;
  const result = await createSessionManager(deps).restore();
  assert.equal(result.kind, "signed-out");
  assert.match(result.message, /sign in again/i);
  assert.equal(state.refreshCalls, 0);
  assert.equal(state.tokens, null);
  assert.equal(state.inProgress, false);
});

test("an invalid refresh and an unsaved rotated token require sign-in", async () => {
  for (const failure of ["invalid", "save failed"]) {
    const { state, deps } = fixture();
    if (failure === "invalid") {
      deps.refresh = async () => { throw new Error("invalid"); };
    } else {
      deps.saveTokens = async () => { throw new Error("save failed"); };
    }
    const result = await createSessionManager(deps).restore();
    assert.equal(result.kind, "signed-out");
    assert.match(result.message, /sign in again/i);
    assert.equal(state.tokens, null);
    assert.equal(state.inProgress, false);
  }
});

test("a failed safety marker does not send the refresh request", async () => {
  const { state, deps } = fixture();
  deps.markRefreshInProgress = async () => { throw new Error("storage unavailable"); };
  await assert.rejects(createSessionManager(deps).restore(), /storage unavailable/);
  assert.equal(state.refreshCalls, 0);
  assert.equal(state.tokens.refreshToken, "old-refresh");
});

test("a failed cleanup leaves the safety marker for the next restore", async () => {
  const { state, deps } = fixture();
  deps.refresh = async () => {
    state.refreshCalls++;
    throw new Error("response lost");
  };
  const clear = deps.clearTokens;
  deps.clearTokens = async () => { throw new Error("storage unavailable"); };
  const manager = createSessionManager(deps);
  await assert.rejects(manager.restore(), /storage unavailable/);
  assert.equal(state.inProgress, true);
  deps.clearTokens = clear;
  const result = await manager.restore();
  assert.equal(result.kind, "signed-out");
  assert.equal(state.refreshCalls, 1);
  assert.equal(state.tokens, null);
});
