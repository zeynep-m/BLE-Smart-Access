const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createDoorConnectionController } = require("./doorConnection.ts");
const { unlockDoor } = require("./unlock.ts");

const tick = () => new Promise((resolve) => setImmediate(resolve));
const door = { deviceId: "device", doorBleId: 7, name: null };
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

function fixture(overrides = {}) {
  const states = [];
  const calls = [];
  const errors = [];
  let disconnected;
  const controller = createDoorConnectionController({
    pauseDiscovery: async () => { calls.push("pause"); return true; },
    connect: async (id) => { calls.push("connect"); return { id }; },
    discover: async (device) => device,
    readStatus: async (_device, id) => { calls.push(`status:${id}`); return { state: "ready" }; },
    readChallenge: async () => { calls.push("challenge"); return "secret"; },
    watchDisconnect: (_id, callback) => {
      disconnected = callback;
      calls.push("watch");
      return () => calls.push("unwatch");
    },
    disconnect: async () => { calls.push("disconnect"); },
    onChange: (state) => states.push(state),
    onError: (error) => errors.push(error),
    ...overrides,
  });
  return { controller, states, calls, errors, latest: () => states.at(-1), drop: (error) => disconnected(error) };
}

test("connects only after stopping discovery, validates status and reads challenge", async () => {
  const f = fixture();
  f.controller.connect(door);
  await tick();
  assert.deepEqual(f.calls, ["pause", "connect", "watch", "status:7", "challenge"]);
  assert.deepEqual(f.latest(), { status: "connected", door, error: null });
  assert.ok(!JSON.stringify(f.states).includes("secret"));
  await f.controller.disconnect();
  assert.deepEqual(f.calls.slice(-2), ["unwatch", "disconnect"]);
  assert.equal(f.latest().status, "idle");
});

test("failed scan stop prevents connecting", async () => {
  const f = fixture({ pauseDiscovery: async () => false });
  f.controller.connect(door);
  await tick();
  assert.equal(f.latest().status, "error");
  assert.ok(!f.calls.includes("connect"));
});

for (const stage of ["status", "busy", "challenge", "discovery"]) {
  test(`${stage} failure disconnects before reporting an error`, async () => {
    const cleanup = deferred();
    const f = fixture({
      ...(stage === "status" ? { readStatus: async () => { throw new Error("invalid status"); } } : {}),
      ...(stage === "busy" ? { readStatus: async () => ({ state: "busy" }) } : {}),
      ...(stage === "challenge" ? { readChallenge: async () => { throw new Error("invalid challenge"); } } : {}),
      ...(stage === "discovery" ? { discover: async () => { throw new Error("service discovery failed"); } } : {}),
      disconnect: async () => cleanup.promise,
    });
    f.controller.connect(door);
    await tick();
    assert.equal(f.latest().status, "connecting");
    cleanup.resolve();
    await tick();
    assert.equal(f.latest().status, "error");
    if (stage === "busy" || stage === "status") assert.ok(!f.calls.includes("challenge"));
  });
}

test("cancellation requests disconnection during a pending connection and handles late success", async () => {
  const pending = deferred();
  const f = fixture({ connect: async () => pending.promise });
  f.controller.connect(door);
  await tick();
  const stopping = f.controller.disconnect();
  await tick();
  assert.equal(f.latest().status, "disconnecting");
  assert.deepEqual(f.calls, ["pause", "disconnect"]);
  pending.resolve();
  await stopping;
  assert.equal(f.latest().status, "idle");
  assert.deepEqual(f.calls, ["pause", "disconnect", "disconnect"]);
  assert.ok(!f.states.some((s) => s.status === "connected"));
});

test("a connection that never settles reports cleanup failure and disconnects if it connects late", async () => {
  const pending = deferred();
  const f = fixture({ connect: async () => pending.promise });
  f.controller.connect(door);
  await tick();
  await f.controller.disconnect();
  assert.equal(f.latest().status, "cleanup-error");
  f.controller.connect(door);
  assert.equal(f.calls.filter((call) => call === "disconnect").length, 1);
  pending.resolve({});
  await tick();
  await tick();
  assert.equal(f.calls.filter((call) => call === "disconnect").length, 2);
  await f.controller.disconnect();
  assert.equal(f.latest().status, "idle");
});

test("a connection that succeeds after cancellation failed is disconnected", async () => {
  const pending = deferred();
  let attempts = 0;
  const f = fixture({
    connect: async () => pending.promise,
    disconnect: async () => { if (++attempts === 1) throw new Error("cancel failed"); },
  });
  f.controller.connect(door);
  await tick();
  await f.controller.disconnect();
  assert.equal(f.latest().status, "cleanup-error");
  pending.resolve({});
  await tick();
  await tick();
  assert.equal(attempts, 2);
  await f.controller.disconnect();
  assert.equal(f.latest().status, "idle");
});

for (const stage of ["discover", "readStatus", "readChallenge"]) {
  test(`cancellation disconnects even if ${stage} never settles`, async () => {
    const pending = deferred();
    const f = fixture({ [stage]: () => pending.promise });
    f.controller.connect(door);
    await tick();
    await f.controller.disconnect();
    assert.equal(f.latest().status, "idle");
    assert.ok(f.calls.includes("disconnect"));
    pending.resolve(stage === "readStatus" ? { state: "ready" } : {});
    await tick();
    assert.ok(!f.states.some((s) => s.status === "connected"));
  });
}

test("unexpected disconnect cancels an in-flight read before permitting scanning", async () => {
  const pending = deferred();
  const f = fixture({ readStatus: async () => pending.promise });
  f.controller.connect(door);
  await tick();
  f.drop(new Error("lost"));
  assert.equal(f.latest().status, "disconnecting");
  await tick();
  assert.equal(f.latest().status, "error");
  pending.resolve({ state: "ready" });
  assert.ok(!f.calls.includes("challenge"));
  assert.ok(!f.calls.includes("disconnect"));
  assert.equal(f.calls.filter((call) => call === "unwatch").length, 1);
});

test("a synchronous disconnect notification does not leave a listener or read status", async () => {
  const calls = [];
  const f = fixture({ watchDisconnect: (_id, callback) => {
    callback(new Error("lost"));
    return () => calls.push("unwatch");
  } });
  f.controller.connect(door);
  await tick();
  assert.equal(f.latest().status, "error");
  assert.deepEqual(calls, ["unwatch"]);
  assert.ok(!f.calls.includes("status:7"));
  assert.ok(!f.calls.includes("disconnect"));
});

test("failed disconnect blocks new connections and can be retried", async () => {
  let attempts = 0;
  const f = fixture({ disconnect: async () => {
    if (++attempts === 1) throw new Error("disconnect failed");
  } });
  f.controller.connect(door);
  await tick();
  await f.controller.disconnect();
  assert.equal(f.latest().status, "cleanup-error");
  f.controller.connect(door);
  assert.equal(f.calls.filter((call) => call === "connect").length, 1);
  await f.controller.disconnect();
  assert.equal(attempts, 2);
  assert.equal(f.latest().status, "idle");
});

test("a stalled disconnect reports an error and does not permit a new connection", async () => {
  const pending = deferred();
  let attempts = 0;
  const f = fixture({ disconnect: async () => { attempts++; await pending.promise; } });
  f.controller.connect(door);
  await tick();
  await f.controller.disconnect();
  assert.equal(f.latest().status, "cleanup-error");
  f.controller.connect(door);
  assert.equal(f.calls.filter((call) => call === "connect").length, 1);
  pending.resolve();
  await f.controller.disconnect();
  assert.equal(attempts, 1);
  assert.equal(f.latest().status, "idle");
});

test("dispose disconnects despite a pending read without publishing stale state", async () => {
  const pending = deferred();
  const f = fixture({ readChallenge: async () => pending.promise });
  f.controller.connect(door);
  await tick();
  const stopping = f.controller.dispose();
  await stopping;
  assert.equal(f.latest().status, "connecting");
  assert.ok(f.calls.includes("disconnect"));
  pending.resolve("secret");
});

test("dispose rejects if disconnection fails", async () => {
  const f = fixture({ disconnect: async () => { throw new Error("disconnect failed"); } });
  f.controller.connect(door);
  await tick();
  await assert.rejects(f.controller.dispose(), /disconnect failed/);
  assert.equal(f.latest().status, "connected");
});

for (const interruption of ["disconnect", "device drop", "session", "dispose"]) {
  test(`${interruption} immediately cancels an active unlock`, async () => {
    let activeSignal;
    const finished = deferred();
    const f = fixture({ unlock: async (_device, _door, signal) => {
      activeSignal = signal;
      await finished.promise;
      return { kind: "unknown", message: "Check the door." };
    } });
    const session = new AbortController();
    f.controller.connect(door);
    await tick();
    const attempt = f.controller.unlock(session.signal);
    assert.ok(activeSignal);
    assert.equal((await f.controller.unlock(session.signal)).kind, "error");
    if (interruption === "disconnect") void f.controller.disconnect();
    if (interruption === "device drop") f.drop(new Error("lost"));
    if (interruption === "session") session.abort();
    if (interruption === "dispose") void f.controller.dispose();
    assert.equal(activeSignal.aborted, true);
    finished.resolve();
    assert.equal((await attempt).kind, "unknown");
    await f.controller.dispose();
  });
}

test("a timed-out write blocks another unlock after reconnect and blocks disposal until it settles", async () => {
  const write = deferred();
  const warning = deferred();
  let writes = 0;
  const f = fixture({
    unlock: (_device, _door, signal, onPendingWrite) => unlockDoor(7, signal, {
      subscribe: () => ({ waitUntilReady: async () => {}, remove() {} }),
      readStatus: async () => ({ state: "ready", device_ref: 3, door_ble_id: 7 }),
      readChallenge: async () => ({ challenge: "challenge" }),
      issue: async () => Response.json({
        decision: "GRANTED", reasonCode: "OK", credential: { blob: "A".repeat(107) },
      }, { status: 201 }),
      requestId: () => "550e8400-e29b-41d4-a716-446655440000",
      write: () => { writes++; return write.promise; },
      responseTimeoutMs: 20,
      onPendingWrite,
    }),
  });
  const session = new AbortController();
  f.controller.connect(door);
  await tick();
  const attempt = f.controller.unlock(session.signal, warning.resolve);
  assert.equal((await warning.promise).kind, "unknown");
  await f.controller.disconnect();
  f.controller.connect(door);
  await tick();
  assert.equal(f.latest().status, "connected");
  assert.equal((await f.controller.unlock(session.signal)).kind, "error");
  assert.equal(writes, 1);
  let disposed = false;
  const stopping = f.controller.dispose().then(() => { disposed = true; });
  await tick();
  assert.equal(disposed, false);
  write.resolve();
  assert.equal((await attempt).kind, "unknown");
  await stopping;
  assert.equal(disposed, true);
});
