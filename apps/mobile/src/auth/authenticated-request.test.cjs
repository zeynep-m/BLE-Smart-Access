const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createAuthenticatedRequests } = require("./authenticated-request.ts");

function fixture() {
  let tokens = { accessToken: "old", refreshToken: "refresh-old" };
  let refreshes = 0;
  const signedOut = [];
  const requests = createAuthenticatedRequests({
    getTokens: async () => tokens,
    refresh: async (token) => {
      assert.equal(token, "refresh-old");
      refreshes++;
      tokens = { accessToken: "new", refreshToken: "refresh-new" };
      return { kind: "authenticated", session: tokens };
    },
    signedOut: (message) => signedOut.push(message),
  });
  return { requests, signedOut, get refreshes() { return refreshes; } };
}

test("concurrent expired requests share the rotated session and retry", async () => {
  const f = fixture();
  const sent = [];
  const send = async (token) => {
    sent.push(token);
    return new Response(null, { status: token === "old" ? 401 : 200 });
  };
  const responses = await Promise.all([f.requests.request(send), f.requests.request(send)]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  assert.equal(f.refreshes, 1);
  assert.deepEqual(sent, ["old", "old", "new", "new"]);
});

test("a request invalidated by logout cannot refresh or retry", async () => {
  const f = fixture();
  let release;
  const response = new Promise((resolve) => { release = resolve; });
  const request = f.requests.request(() => response);
  await new Promise((resolve) => setImmediate(resolve));
  f.requests.invalidate();
  release(new Response(null, { status: 401 }));
  await assert.rejects(request, /cancelled/i);
  assert.equal(f.refreshes, 0);
});

test("invalid refresh signs out and is not retried", async () => {
  const messages = [];
  let sends = 0;
  const requests = createAuthenticatedRequests({
    getTokens: async () => ({ accessToken: "old", refreshToken: "invalid" }),
    refresh: async () => ({ kind: "signed-out", message: "Sign in again." }),
    signedOut: (message) => messages.push(message),
  });
  await assert.rejects(requests.request(async () => {
    sends++;
    return new Response(null, { status: 401 });
  }), /sign in again/i);
  assert.equal(sends, 1);
  assert.deepEqual(messages, ["Sign in again."]);
});

test("logout waits for an in-flight refresh before accessing stored tokens", async () => {
  let release;
  let started;
  const inRefresh = new Promise((resolve) => { started = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  let tokens = { accessToken: "old", refreshToken: "old" };
  const requests = createAuthenticatedRequests({
    getTokens: async () => tokens,
    refresh: async () => {
      started();
      await wait;
      tokens = { accessToken: "new", refreshToken: "new" };
      return { kind: "authenticated", session: tokens };
    },
    signedOut: () => assert.fail("unexpected sign out"),
  });
  const request = requests.request(async () => new Response(null, { status: 401 }));
  await inRefresh;
  requests.invalidate();
  const logout = requests.exclusive(async () => tokens.accessToken);
  release();
  await assert.rejects(request, /cancelled/i);
  assert.equal(await logout, "new");
});

test("cancelling during refresh completes rotation without retrying the request", async () => {
  let release;
  let started;
  const inRefresh = new Promise((resolve) => { started = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  let tokens = { accessToken: "old", refreshToken: "old" };
  let sends = 0;
  const requests = createAuthenticatedRequests({
    getTokens: async () => tokens,
    refresh: async () => {
      started();
      await wait;
      tokens = { accessToken: "new", refreshToken: "new" };
      return { kind: "authenticated", session: tokens };
    },
    signedOut: () => assert.fail("unexpected sign out"),
  });
  const controller = new AbortController();
  const request = requests.request(async () => {
    sends++;
    return new Response(null, { status: 401 });
  }, controller.signal);
  await inRefresh;
  controller.abort();
  release();
  await assert.rejects(request, /cancelled/i);
  assert.equal(tokens.refreshToken, "new");
  assert.equal(sends, 1);
});
