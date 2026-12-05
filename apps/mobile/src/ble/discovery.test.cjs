const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createDiscoveryController } = require("./discovery.ts");

const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture(options = {}) {
  const states = [];
  const scans = [];
  const errors = [];
  const controller = createDiscoveryController({
    startScan: options.startScan ?? ((onDevice, onError) => {
      const scan = { onDevice, onError, stops: 0 };
      scans.push(scan);
      return { started: Promise.resolve(), stop: async () => { scan.stops++; } };
    }),
    parseDevice: (device) => device.valid ? {
      deviceId: device.id,
      doorBleId: device.doorBleId,
      name: device.name ?? null,
    } : null,
    onChange: (state) => states.push(state),
    onCleanupError: (error) => errors.push(error),
    scanDurationMs: options.scanDurationMs ?? 60_000,
  });
  return { controller, states, scans, errors, latest: () => states.at(-1) };
}

test("shows only valid discoveries once and finishes the bounded scan", async () => {
  const f = fixture({ scanDurationMs: 20 });
  f.controller.start();
  await tick();
  const scan = f.scans[0];
  assert.equal(scan.onDevice({ id: "x", valid: false }), false);
  assert.equal(scan.onDevice({ id: "x", valid: true, doorBleId: 7 }), true);
  scan.onDevice({ id: "x", valid: true, doorBleId: 7 });
  assert.deepEqual(f.latest().doors, [{ deviceId: "x", doorBleId: 7, name: null }]);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(f.latest().status, "complete");
  assert.equal(scan.stops, 1);
  await f.controller.dispose();
});

test("pause ignores late results and serializes a restart behind pending startup", async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const starts = [];
  let stops = 0;
  const f = fixture({
    startScan: (onDevice, onError) => {
      starts.push({ onDevice, onError });
      return { started: starts.length === 1 ? pending : Promise.resolve(), stop: async () => { stops++; } };
    },
  });
  f.controller.start();
  await tick();
  f.controller.pause();
  f.controller.start();
  assert.equal(starts[0].onDevice({ id: "old", valid: true, doorBleId: 1 }), false);
  release();
  await tick();
  assert.equal(stops, 1);
  assert.equal(starts.length, 2);
  starts[1].onDevice({ id: "new", valid: true, doorBleId: 2 });
  assert.deepEqual(f.latest().doors.map((door) => door.doorBleId), [2]);
  await f.controller.dispose();
  assert.equal(stops, 2);
});

test("scan errors stop the scan, clear results and allow a fresh retry", async () => {
  const f = fixture();
  f.controller.start();
  await tick();
  const scan = f.scans[0];
  scan.onDevice({ id: "x", valid: true, doorBleId: 4 });
  scan.onError(new Error("scan failed"));
  await tick();
  assert.equal(f.latest().status, "error");
  assert.deepEqual(f.latest().doors, []);
  assert.equal(scan.stops, 1);
  assert.equal(f.errors.length, 1);
  f.controller.start();
  await tick();
  assert.equal(f.scans.length, 2);
  assert.equal(f.latest().status, "scanning");
  await f.controller.dispose();
});

test("a startup failure is surfaced and cleans up the scan", async () => {
  let stops = 0;
  const f = fixture({ startScan: () => ({
    started: Promise.reject(new Error("native startup failed")),
    stop: async () => { stops++; },
  }) });
  f.controller.start();
  await tick();
  assert.equal(f.latest().status, "error");
  assert.match(f.latest().error, /scanning failed/i);
  assert.equal(stops, 1);
  await f.controller.dispose();
});

test("a failed stop is surfaced and retried before another scan starts", async () => {
  let starts = 0;
  let attempts = 0;
  const f = fixture({
    startScan: () => {
      starts++;
      return { started: Promise.resolve(), stop: async () => {
        attempts++;
        if (attempts === 1) throw new Error("stop failed");
      } };
    },
  });
  f.controller.start();
  await tick();
  f.controller.pause();
  await tick();
  assert.equal(f.latest().status, "error");
  f.controller.start();
  await tick();
  assert.equal(attempts, 2);
  assert.equal(starts, 2);
  await f.controller.dispose();
});

test("a successful restart clears an older cleanup error", async () => {
  let starts = 0;
  let attempts = 0;
  const f = fixture({
    startScan: () => {
      starts++;
      return { started: Promise.resolve(), stop: async () => {
        attempts++;
        if (attempts === 1) throw new Error("stop failed");
      } };
    },
  });
  f.controller.start();
  await tick();
  f.controller.pause();
  f.controller.start();
  await tick();
  assert.equal(starts, 2);
  assert.equal(f.latest().status, "scanning");
  assert.equal(f.latest().error, null);
  await f.controller.dispose();
});
