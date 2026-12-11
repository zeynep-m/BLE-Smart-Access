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

test("a backend network failure does not retry or write", async () => {
  let attempts = 0;
  const f = fixture({ issue: async () => { attempts++; throw Error("network"); } });
  const result = await unlockDoor(7, new AbortController().signal, f.deps);
  assert.equal(result.kind, "error");
  assert.match(result.message, /wait a minute/i);
  assert.equal(attempts, 1);
  assert.ok(!f.calls.includes("write"));
});

test("credential issuance timeout aborts the request without writing or retrying", async () => {
  let issueSignal;
  let attempts = 0;
  const f = fixture({
    issueTimeoutMs: 10,
    issue: async (_door, _challenge, signal) => {
      attempts++;
      issueSignal = signal;
      return new Promise(() => {});
    },
  });
  const result = await unlockDoor(7, new AbortController().signal, f.deps);
  assert.equal(result.kind, "error");
  assert.match(result.message, /wait a minute/i);
  assert.equal(issueSignal.aborted, true);
  assert.equal(attempts, 1);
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
