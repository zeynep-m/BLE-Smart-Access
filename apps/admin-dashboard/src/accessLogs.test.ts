import { afterEach, describe, expect, it, vi } from "vitest";
import { listAccessLogs, monitorAccessLogs, reviewAccessLog, type LogQuery } from "./accessLogs";

const query: LogQuery = { userId: "", doorId: "", date: "", decision: "", cursor: null };
const log = {
  id: "dec-1", occurredAt: "2026-12-01T12:00:00Z", receivedAt: "2026-12-01T12:00:01Z",
  userId: null, userName: null, doorId: null, doorName: null, decision: "DENIED", reasonCode: "NO_PERMISSION",
  source: "issuance", reviewStatus: "not_required", riskScore: null,
};
const page = (data: unknown[] = [log]) => new Response(JSON.stringify({ data, page: { nextCursor: null } }));

function createStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
    cancel,
  });
  return {
    cancel,
    send(value: string | Uint8Array) {
      controller.enqueue(typeof value === "string" ? new TextEncoder().encode(value) : value);
    },
    close() { controller.close(); },
    response(signal: AbortSignal) {
      signal.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")), { once: true });
      return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
    },
  };
}

const callbacks = () => ({ onConnection: vi.fn(), onLoading: vi.fn(), onPage: vi.fn(), onError: vi.fn(), onUnauthorized: vi.fn() });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("access records", () => {
  it("requests a filtered page with a bearer token and accepts optional fields", async () => {
    const fetchMock = vi.fn().mockResolvedValue(page([{ ...log, userName: undefined, riskScore: undefined }]));
    vi.stubGlobal("fetch", fetchMock);
    const result = await listAccessLogs("token", { ...query, userId: "user", decision: "DENIED", cursor: "next+cursor" });
    expect(result.logs[0]).toMatchObject({ userName: null, riskScore: null });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/access-logs?limit=50&userId=user&decision=DENIED&cursor=next%2Bcursor",
      expect.objectContaining({ headers: { Authorization: "Bearer token" }, credentials: "same-origin" }),
    );
  });

  it("filters by review status", async () => {
    const fetchMock = vi.fn().mockResolvedValue(page());
    vi.stubGlobal("fetch", fetchMock);
    await listAccessLogs("token", { ...query, reviewStatus: "pending" });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/access-logs?limit=50&reviewStatus=pending");
  });

  it("sends an offline review with a trimmed note and returns the updated record", async () => {
    const reviewed = { ...log, id: "evt/1", source: "device", decision: "GRANTED", reviewStatus: "flagged" };
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify(reviewed))));
    vi.stubGlobal("fetch", fetchMock);
    const result = await reviewAccessLog("token", "evt/1", "flagged", "  wrong person  ");
    expect(result.reviewStatus).toBe("flagged");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/v1/access-logs/evt%2F1/review");
    expect(init).toMatchObject({ method: "POST", headers: { Authorization: "Bearer token", "Content-Type": "application/json" } });
    expect(JSON.parse(init.body)).toEqual({ reviewStatus: "flagged", note: "wrong person" });
    await reviewAccessLog("token", "evt/1", "approved", "   ");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ reviewStatus: "approved" });
  });

  it("reports review failures without sending an over-long note", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockRejectedValueOnce(new TypeError("offline"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(reviewAccessLog("token", "id", "approved")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/already reviewed/) });
    await expect(reviewAccessLog("token", "id", "approved")).rejects.toMatchObject({ status: 401 });
    await expect(reviewAccessLog("token", "id", "approved")).rejects.toThrow(/may have been saved/);
    await expect(reviewAccessLog("token", "id", "approved", "x".repeat(501))).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("reports invalid responses and authorization failures", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(page([{ ...log, decision: "UNKNOWN" }]))
      .mockResolvedValueOnce(new Response(null, { status: 401 })));
    await expect(listAccessLogs("token", query)).rejects.toThrow("invalid access record");
    await expect(listAccessLogs("token", query)).rejects.toMatchObject({ status: 401 });
  });

  it("uses the local calendar day as a half-open date range", async () => {
    const fetchMock = vi.fn().mockResolvedValue(page());
    vi.stubGlobal("fetch", fetchMock);
    await listAccessLogs("token", { ...query, date: "2026-12-01" });
    const params = new URL(fetchMock.mock.calls[0][0], "http://localhost").searchParams;
    expect(params.get("from")).toBe(new Date("2026-12-01T00:00:00").toISOString());
    expect(params.get("to")).toBe(new Date("2026-12-02T00:00:00").toISOString());
  });

  it("opens the stream before loading and reloads if an event arrives during a fetch", async () => {
    vi.useFakeTimers();
    const stream = createStream();
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn()
      .mockImplementationOnce((_url: string, options: RequestInit) => Promise.resolve(stream.response(options.signal!)))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(page([{ ...log, riskScore: 0.8 }]));
    vi.stubGlobal("fetch", fetchMock);
    const handlers = callbacks();
    const monitor = monitorAccessLogs("secret", query, handlers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/access-logs/stream", expect.objectContaining({
      headers: { Authorization: "Bearer secret", Accept: "text/event-stream" },
      credentials: "same-origin",
    }));

    const frame = new TextEncoder().encode(": café\r\nid: 5\r\nevent: ready\r\ndata: {}\r\n");
    const split = frame.indexOf(0xc3) + 1;
    stream.send(frame.slice(0, split));
    stream.send(frame.slice(split));
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    stream.send("\r");
    stream.send("\n");
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    stream.send("event: risk-update\rdata: {}\r\r");
    await vi.advanceTimersByTimeAsync(0);
    finish(page());
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(handlers.onPage).toHaveBeenLastCalledWith(expect.objectContaining({ logs: [expect.objectContaining({ riskScore: 0.8 })] }));
    monitor.stop();
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("reloads after a listener outage and reconnects without a new token", async () => {
    vi.useFakeTimers();
    const first = createStream();
    const second = createStream();
    const fetchMock = vi.fn()
      .mockImplementationOnce((_url: string, options: RequestInit) => Promise.resolve(first.response(options.signal!)))
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(page())
      .mockImplementationOnce((_url: string, options: RequestInit) => Promise.resolve(second.response(options.signal!)))
      .mockResolvedValueOnce(page());
    vi.stubGlobal("fetch", fetchMock);
    const handlers = callbacks();
    const monitor = monitorAccessLogs("secret", query, handlers);
    first.send("event: ready\ndata: {}\n\n");
    await vi.advanceTimersByTimeAsync(200);
    first.send("event: resync\ndata: {}\n\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(first.cancel).toHaveBeenCalledTimes(1);
    expect(handlers.onConnection).toHaveBeenLastCalledWith("reconnecting");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock.mock.calls[3][0]).toBe("/api/v1/access-logs/stream");
    expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe("Bearer secret");
    second.send("event: ready\ndata: {}\n\n");
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    monitor.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it.each(["session-ended", "stream 401", "snapshot 401"])("ends the session once on %s", async (failure) => {
    vi.useFakeTimers();
    const stream = createStream();
    const fetchMock = vi.fn()
      .mockImplementationOnce((_url: string, options: RequestInit) => Promise.resolve(
        failure === "stream 401" ? new Response(null, { status: 401 }) : stream.response(options.signal!),
      ))
      .mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const handlers = callbacks();
    const monitor = monitorAccessLogs("token", query, handlers);
    if (failure === "session-ended") stream.send("event: session-ended\ndata: {}\n\n");
    if (failure === "snapshot 401") stream.send("event: ready\ndata: {}\n\n");
    await vi.advanceTimersByTimeAsync(200);
    expect(handlers.onUnauthorized).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(handlers.onUnauthorized).toHaveBeenCalledTimes(1);
    monitor.stop();
  });

  it("ignores an in-flight response after leaving the page", async () => {
    vi.useFakeTimers();
    const stream = createStream();
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn()
      .mockImplementationOnce((_url: string, options: RequestInit) => Promise.resolve(stream.response(options.signal!)))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    const handlers = callbacks();
    const monitor = monitorAccessLogs("token", query, handlers);
    stream.send("event: ready\ndata: {}\n\n");
    await vi.advanceTimersByTimeAsync(200);
    monitor.stop();
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(true);
    finish(page());
    await vi.advanceTimersByTimeAsync(0);
    expect(handlers.onPage).not.toHaveBeenCalled();
  });

  it.each([403, 429, 503])("reports stream HTTP %i and retries", async (status) => {
    vi.useFakeTimers();
    const stream = createStream();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(page())
      .mockImplementationOnce((_url: string, options: RequestInit) => Promise.resolve(stream.response(options.signal!)));
    vi.stubGlobal("fetch", fetchMock);
    const handlers = callbacks();
    const monitor = monitorAccessLogs("token", query, handlers);
    await vi.advanceTimersByTimeAsync(0);
    expect(handlers.onError).toHaveBeenCalledWith(`Live updates are unavailable (HTTP ${status}).`);
    expect(handlers.onConnection).toHaveBeenLastCalledWith("reconnecting");
    expect(handlers.onUnauthorized).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    monitor.stop();
  });

  it.each(["headers", "ready event"])("times out waiting for %s, loads records and retries", async (waitingFor) => {
    vi.useFakeTimers();
    const stalled = createStream();
    const next = createStream();
    let attempts = 0;
    const fetchMock = vi.fn((url: string, options: RequestInit) => {
      if (url !== "/api/v1/access-logs/stream") return Promise.resolve(page());
      attempts++;
      if (attempts > 1) return Promise.resolve(next.response(options.signal!));
      if (waitingFor === "ready event") return Promise.resolve(stalled.response(options.signal!));
      return new Promise<Response>((_resolve, reject) => {
        options.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const handlers = callbacks();
    const monitor = monitorAccessLogs("token", query, handlers);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(handlers.onConnection).toHaveBeenLastCalledWith("connecting");
    await vi.advanceTimersByTimeAsync(1);
    expect(handlers.onError).toHaveBeenCalledWith("Live updates timed out while connecting.");
    expect(handlers.onConnection).toHaveBeenLastCalledWith("reconnecting");
    await vi.advanceTimersByTimeAsync(200);
    expect(handlers.onPage).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[1][1].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(9_800);
    expect(attempts).toBe(2);
    next.send("event: ready\ndata: {}\n\n");
    await vi.advanceTimersByTimeAsync(200);
    expect(handlers.onConnection).toHaveBeenLastCalledWith("live");
    expect(handlers.onPage).toHaveBeenCalledTimes(2);
    monitor.stop();
  });

  it("reconnects on an unexpected stream close and rejects incomplete frames", async () => {
    vi.useFakeTimers();
    const stream = createStream();
    const next = createStream();
    const fetchMock = vi.fn()
      .mockImplementationOnce((_url: string, options: RequestInit) => Promise.resolve(stream.response(options.signal!)))
      .mockResolvedValueOnce(page())
      .mockImplementationOnce((_url: string, options: RequestInit) => Promise.resolve(next.response(options.signal!)));
    vi.stubGlobal("fetch", fetchMock);
    const handlers = callbacks();
    const monitor = monitorAccessLogs("token", query, handlers);
    stream.send("event: ready\n\nevent: ready\ndata: {}");
    stream.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(handlers.onConnection).not.toHaveBeenCalledWith("live");
    expect(handlers.onConnection).toHaveBeenLastCalledWith("reconnecting");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    monitor.stop();
  });
});
