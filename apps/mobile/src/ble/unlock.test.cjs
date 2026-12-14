const assert = require("node:assert/strict");
const { test } = require("node:test");
const { unlockDoor } = require("./unlock.ts");

const requestId = "550e8400-e29b-41d4-a716-446655440000";
const credential = "A".repeat(107);
const encoded = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

function fixture(overrides = {}) {
  const calls = [];
  let receive;
  let fail;
  let sent;
  let removed = 0;
  const written = deferred();
  const deps = {
    subscribe: (onValue, onError) => {
      calls.push("subscribe");
      receive = onValue;
      fail = onError;
      return {
        waitUntilReady: async () => { calls.push("ready"); },
        remove: () => { removed++; },
      };
    },
    readStatus: async () => {
      calls.push("status");
      return { state: "ready", device_ref: 3, door_ble_id: 7 };
    },
    readChallenge: async () => { calls.push("challenge"); return { challenge: "test-challenge" }; },
    issue: async (id, challenge) => {
      calls.push("issue");
      assert.equal(id, 7);
      assert.equal(challenge, "test-challenge");
      return Response.json({ decision: "GRANTED", reasonCode: "OK", credential: { blob: credential } }, { status: 201 });
    },
    requestId: () => requestId,
    write: async (payload) => { calls.push("write"); sent = JSON.parse(payload); written.resolve(); },
    responseTimeoutMs: 5_000,
    ...overrides,
  };
  return {
    deps, calls, written: written.promise,
    result: (value) => receive(encoded(value)),
    fail: () => fail(),
    get sent() { return sent; },
    get removed() { return removed; },
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const granted = { version: 1, type: "unlock_result", request_id: requestId, result: "granted", reason: null };

test("subscribes before issuing and writing, and accepts only the matching result", async () => {
  const f = fixture();
  const result = unlockDoor(7, new AbortController().signal, f.deps);
  await f.written;
  assert.deepEqual(f.calls, ["subscribe", "ready", "status", "challenge", "issue", "write"]);
  assert.deepEqual(f.sent, {
    version: 1, type: "unlock_request", request_id: requestId, device_ref: 3, door_ble_id: 7, credential,
  });
  f.result({ ...granted, request_id: "another" });
  f.result(granted);
  assert.equal((await result).kind, "granted");
  assert.equal(f.removed, 1);
});

test("refuses a mismatched status or failed notification setup before issuance", async () => {
  const f = fixture({ readStatus: async () => ({ state: "ready", device_ref: 3, door_ble_id: 8 }) });
  assert.equal((await unlockDoor(7, new AbortController().signal, f.deps)).kind, "error");
  assert.ok(!f.calls.includes("issue"));
  const broken = fixture({ subscribe: () => ({ waitUntilReady: async () => { throw Error("not ready"); }, remove() {} }) });
  assert.equal((await unlockDoor(7, new AbortController().signal, broken.deps)).kind, "error");
  assert.ok(!broken.calls.includes("issue"));
  const invalidUuid = fixture({ requestId: () => "not-a-uuid" });
  assert.equal((await unlockDoor(7, new AbortController().signal, invalidUuid.deps)).kind, "error");
  assert.ok(!invalidUuid.calls.includes("issue"));
});

test("denied or malformed issuance never writes a credential", async () => {
  const denied = fixture({ issue: async () => new Response(null, { status: 403 }) });
  assert.equal((await unlockDoor(7, new AbortController().signal, denied.deps)).kind, "denied");
  assert.ok(!denied.calls.includes("write"));
  const invalid = fixture({ issue: async () => Response.json({ decision: "GRANTED", credential: { blob: "short" } }, { status: 201 }) });
  assert.equal((await unlockDoor(7, new AbortController().signal, invalid.deps)).kind, "error");
  assert.ok(!invalid.calls.includes("write"));
});

test("cancellation during issuance prevents a stale write", async () => {
  const pending = deferred();
  const f = fixture({ issue: () => pending.promise });
  const controller = new AbortController();
  const result = unlockDoor(7, controller.signal, f.deps);
  await tick();
  controller.abort();
  pending.resolve(Response.json({ decision: "GRANTED", reasonCode: "OK", credential: { blob: credential } }, { status: 201 }));
  assert.equal((await result).kind, "error");
  assert.ok(!f.calls.includes("write"));
  assert.equal(f.removed, 1);
});

for (const stage of ["status", "challenge"]) {
  test(`cancellation during a pending ${stage} read settles without issuing or writing`, async () => {
    const pending = deferred();
    const f = fixture(stage === "status"
      ? { readStatus: () => pending.promise }
      : { readChallenge: () => pending.promise });
    const controller = new AbortController();
    const result = unlockDoor(7, controller.signal, f.deps);
    await tick();
    controller.abort();
    assert.equal((await result).kind, "error");
    assert.ok(!f.calls.includes("issue"));
    assert.ok(!f.calls.includes("write"));
    assert.equal(f.removed, 1);
    pending.resolve();
  });
}

for (const failure of ["abort", "timeout", "write", "notification", "malformed"]) {
  test(`${failure} after a write reports an unknown outcome`, async () => {
    const f = fixture(failure === "write" ? { write: async () => { throw Error("write failed"); } } :
      failure === "timeout" ? { responseTimeoutMs: 30 } : {});
    const controller = new AbortController();
    const result = unlockDoor(7, controller.signal, f.deps);
    await tick();
    if (failure === "abort") controller.abort();
    if (failure === "notification") f.fail();
    if (failure === "malformed") f.result({ ...granted, reason: "invalid" });
    assert.equal((await result).kind, "unknown");
    assert.equal(f.removed, 1);
  });
}

test("an error from the auth layer (not a network error) is not retried", async () => {
  let attempts = 0;
  const f = fixture({ issue: async () => { attempts++; throw Error("Your session has expired. Please sign in again."); } });
  const result = await unlockDoor(7, new AbortController().signal, f.deps);
  assert.equal(result.kind, "error");
  assert.match(result.message, /wait a minute/i);
  assert.equal(attempts, 1);
  assert.ok(!f.calls.includes("write"));
});

test("credential issuance timeouts are retried with the same request id, then give up without writing", async () => {
  const signals = [];
  const ids = new Set();
  const f = fixture({
    issueTimeoutMs: 10,
    issueRetryDelaysMs: [1, 1],
    issue: async (_door, _challenge, id, signal) => {
      signals.push(signal);
      ids.add(id);
      return new Promise(() => {});
    },
  });
  const result = await unlockDoor(7, new AbortController().signal, f.deps);
  assert.equal(result.kind, "error");
  assert.match(result.message, /wait a minute/i);
  assert.equal(signals.length, 3);
  assert.ok(signals.every((s) => s.aborted));
  assert.deepEqual([...ids], [requestId]);
  assert.ok(!f.calls.includes("write"));
});

// SW-T40: retry of the credential request before anything is written to the door.
const grantedResponse = () => Response.json({ decision: "GRANTED", reasonCode: "OK", credential: { blob: credential } }, { status: 201 });
function flaky(failures, { delays = [1, 1] } = {}) {
  const seen = [];
  const f = fixture({
    issueRetryDelaysMs: delays,
    issue: async (id, challenge, rid) => {
      seen.push([id, challenge, rid]);
      const failure = failures[seen.length - 1];
      if (failure === "offline") throw new TypeError("Network request failed");
      if (typeof failure === "number") return new Response(null, { status: failure });
      if (failure instanceof Response) return failure;
      return grantedResponse();
    },
  });
  return { f, seen };
}

test("network drops and 5xx are retried with the same door, challenge and request id, then the door is opened", async () => {
  for (const failures of [["offline", "offline"], [503], [502, "offline"], [500], [504]]) {
    const { f, seen } = flaky(failures);
    const result = unlockDoor(7, new AbortController().signal, f.deps);
    await f.written;
    f.result(granted);
    assert.equal((await result).kind, "granted", JSON.stringify(failures));
    assert.equal(seen.length, failures.length + 1);
    assert.ok(seen.every((call) => JSON.stringify(call) === JSON.stringify([7, "test-challenge", requestId])));
    assert.equal(f.calls.filter((c) => c === "write").length, 1);
    assert.equal(f.sent.request_id, requestId);
  }
});

test("no network at all: an offline outcome that asks for a connection, nothing written", async () => {
  const { f, seen } = flaky(["offline", "offline", "offline"]);
  const result = await unlockDoor(7, new AbortController().signal, f.deps);
  assert.equal(result.kind, "offline");
  assert.match(result.message, /no internet connection/i);
  assert.equal(seen.length, 3);
  assert.ok(!f.calls.includes("write"));
});

test("the server answered at least once: not called offline, the usual error", async () => {
  const { f } = flaky(["offline", 503, "offline"]);
  const result = await unlockDoor(7, new AbortController().signal, f.deps);
  assert.equal(result.kind, "error");
  assert.ok(!f.calls.includes("write"));
});

test("a denial or a client error is final, never retried", async () => {
  for (const [status, kind] of [[403, "denied"], [400, "error"], [404, "error"]]) {
    const { f, seen } = flaky([status]);
    assert.equal((await unlockDoor(7, new AbortController().signal, f.deps)).kind, kind);
    assert.equal(seen.length, 1, String(status));
  }
});

test("retries stop when the challenge would be too old, and honour Retry-After", async () => {
  let clock = 0;
  const { f, seen } = flaky(["offline", "offline", "offline"], { delays: [1, 1] });
  f.deps.now = () => clock;
  f.deps.issueBudgetMs = 1_000;
  const issue = f.deps.issue;
  f.deps.issue = (...args) => { clock += 600; return issue(...args); };
  assert.equal((await unlockDoor(7, new AbortController().signal, f.deps)).kind, "offline");
  assert.equal(seen.length, 2, "the third attempt would start after the budget");

  const limited = flaky([new Response(null, { status: 429, headers: { "retry-after": "60" } })]);
  assert.equal((await unlockDoor(7, new AbortController().signal, limited.f.deps)).kind, "error");
  assert.equal(limited.seen.length, 1, "a minute is longer than the challenge lives");

  const shortWait = flaky([new Response(null, { status: 429, headers: { "retry-after": "1" } })], { delays: [1] });
  const started = Date.now();
  const result = unlockDoor(7, new AbortController().signal, shortWait.f.deps);
  await shortWait.f.written;
  assert.ok(Date.now() - started >= 950, "waited for Retry-After");
  shortWait.f.result(granted);
  assert.equal((await result).kind, "granted");
});

test("cancelling while waiting to retry stops at once, without another request", async () => {
  const controller = new AbortController();
  const { f, seen } = flaky(["offline", "offline"], { delays: [5_000, 5_000] });
  const result = unlockDoor(7, controller.signal, f.deps);
  while (seen.length < 1) await tick();
  controller.abort();
  assert.equal((await result).kind, "error");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen.length, 1);
  assert.ok(!f.calls.includes("write"));
});

test("a lost BLE notification during retries stops them", async () => {
  const { f, seen } = flaky(["offline", "offline"], { delays: [20, 20] });
  const result = unlockDoor(7, new AbortController().signal, f.deps);
  while (seen.length < 1) await tick();
  f.fail();
  assert.equal((await result).kind, "error");
  assert.equal(seen.length, 1);
  assert.ok(!f.calls.includes("write"));
});

test("unknown denial reasons are not reported as a confirmed denial", async () => {
  const f = fixture();
  const result = unlockDoor(7, new AbortController().signal, f.deps);
  await tick();
  f.result({ ...granted, result: "denied", reason: "unexpected" });
  assert.equal((await result).kind, "unknown");
});

test("a response before the write completes cannot finish the attempt early", async () => {
  const pendingWrite = deferred();
  const f = fixture({ write: () => pendingWrite.promise });
  const controller = new AbortController();
  const result = unlockDoor(7, controller.signal, f.deps);
  await tick();
  f.result(granted);
  controller.abort();
  pendingWrite.resolve();
  assert.equal((await result).kind, "unknown");
});

for (const interruption of ["timeout", "abort", "notification", "malformed"]) {
  test(`${interruption} reports unknown but keeps the attempt and monitor until the write settles`, async () => {
    const pendingWrite = deferred();
    const reported = deferred();
    const f = fixture({
      write: () => pendingWrite.promise,
      responseTimeoutMs: 20,
      onPendingWrite: (outcome) => reported.resolve(outcome),
    });
    const controller = new AbortController();
    let finished = false;
    const result = unlockDoor(7, controller.signal, f.deps).then((outcome) => {
      finished = true;
      return outcome;
    });
    await tick();
    if (interruption === "abort") controller.abort();
    if (interruption === "notification") f.fail();
    if (interruption === "malformed") f.result({ ...granted, reason: "invalid" });
    assert.equal((await reported.promise).kind, "unknown");
    assert.equal(finished, false);
    assert.equal(f.removed, 0);
    f.result(granted);
    if (interruption === "notification") pendingWrite.reject(Error("late write failure"));
    else pendingWrite.resolve();
    assert.equal((await result).kind, "unknown");
    assert.equal(f.removed, 1);
  });
}

// SW-T42: step timings for the bench latency measurement.
test("reports how long each step took, once, after the outcome", async () => {
  let clock = 1_000;
  const timings = [];
  const step = (ms, value) => async () => { clock += ms; return value; };
  const f = fixture({
    now: () => clock,
    onTiming: (timing) => timings.push(timing),
    readStatus: step(30, { state: "ready", device_ref: 3, door_ble_id: 7 }),
    readChallenge: step(20, { challenge: "test-challenge" }),
    issue: async () => {
      clock += 150;
      return Response.json({ decision: "GRANTED", reasonCode: "OK", credential: { blob: credential } }, { status: 201 });
    },
  });
  const result = unlockDoor(7, new AbortController().signal, f.deps);
  await f.written;
  clock += 400;
  f.result(granted);
  assert.equal((await result).kind, "granted");
  assert.deepEqual(timings, [{
    outcome: "granted", totalMs: 600, notifyReadyMs: 0, statusMs: 30, challengeMs: 20, credentialMs: 150,
    credentialAttempts: 1, resultMs: 400,
  }]);
});

test("timing counts credential retries, leaves skipped steps null, and never changes the outcome", async () => {
  const timings = [];
  let calls = 0;
  const retried = fixture({
    issueRetryDelaysMs: [1],
    onTiming: (timing) => timings.push(timing),
    issue: async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("Network request failed");
      return new Response(null, { status: 403 });
    },
  });
  assert.equal((await unlockDoor(7, new AbortController().signal, retried.deps)).kind, "denied");
  assert.equal(timings.length, 1);
  assert.equal(timings[0].outcome, "denied");
  assert.equal(timings[0].credentialAttempts, 2);
  assert.equal(timings[0].resultMs, null);

  const throwing = fixture({ onTiming: () => { throw new Error("display failed"); } });
  const result = unlockDoor(7, new AbortController().signal, throwing.deps);
  await throwing.written;
  throwing.result(granted);
  assert.equal((await result).kind, "granted");
});
