const assert = require("node:assert/strict");
const { test } = require("node:test");
const { fetchAccessPage, parseAccessPage, recordTime } = require("./access-history.ts");

const record = {
  id: "evt-1",
  doorId: null,
  doorName: null,
  occurredAt: "2026-01-01T10:00:00Z",
  receivedAt: "2026-01-02T10:00:00Z",
  timeSource: "server_receipt",
  decision: "GRANTED",
  reasonCode: "OK",
  source: "device",
};

test("parses pages and rejects malformed records or cursors", () => {
  assert.deepEqual(parseAccessPage({ data: [record], page: { nextCursor: "next" } }), {
    data: [record], nextCursor: "next",
  });
  for (const value of [
    { data: [{ ...record, decision: "OPENED" }], page: { nextCursor: null } },
    { data: [record], page: { nextCursor: 123 } },
    { data: [{ ...record, receivedAt: "bad" }], page: { nextCursor: null } },
  ]) assert.throws(() => parseAccessPage(value), /invalid response/);
});

test("receipt times and unknown time sources never claim an access time", () => {
  assert.match(recordTime(record), /^Access time unknown · Received /);
  assert.match(recordTime({ ...record, timeSource: undefined }), /^Access time unknown/);
  assert.match(recordTime({ ...record, timeSource: "device_uptime" }), /^Estimated access time:/);
  assert.match(recordTime({ ...record, source: "issuance", timeSource: "server_clock" }), /^Decision time:/);
});

test("requests an opaque cursor safely and surfaces API errors", async () => {
  const controller = new AbortController();
  let path;
  const get = async (url) => {
    path = url;
    return Response.json({ data: [], page: { nextCursor: null } });
  };
  assert.deepEqual(await fetchAccessPage(get, "a+/=", controller.signal), { data: [], nextCursor: null });
  assert.equal(path, "/me/access-logs?cursor=a%2B%2F%3D");
  await assert.rejects(fetchAccessPage(async () => new Response(null, { status: 503 }), null, controller.signal), /503/);
  await assert.rejects(fetchAccessPage(async () => new Response("bad"), null, controller.signal), /invalid response/);
});
