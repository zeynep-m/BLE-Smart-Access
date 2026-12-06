import { afterEach, describe, expect, it, vi } from "vitest";
import { listAccessLogs, monitorAccessLogs, type LogQuery } from "./accessLogs";

const query: LogQuery = { userId: "", doorId: "", date: "", decision: "", cursor: null };
const log = {
  id: "dec-1", occurredAt: "2026-12-01T12:00:00Z", receivedAt: "2026-12-01T12:00:01Z",
  userId: null, userName: null, doorId: null, doorName: null, decision: "DENIED", reasonCode: "NO_PERMISSION",
  source: "issuance", reviewStatus: "not_required", riskScore: null,
};
const page = (data: unknown[] = [log]) => new Response(JSON.stringify({ data, page: { nextCursor: null } }));

class FakeEventSource extends EventTarget {
  static instances: FakeEventSource[] = [];
  closed = false;
  constructor(readonly url: string) {
    super();
    FakeEventSource.instances.push(this);
  }
  close() { this.closed = true; }
  emit(name: string) { this.dispatchEvent(new Event(name)); }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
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
    vi.stubGlobal("EventSource", FakeEventSource);
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(page([{ ...log, riskScore: 0.8 }]));
    vi.stubGlobal("fetch", fetchMock);
    const callbacks = { onConnection: vi.fn(), onLoading: vi.fn(), onPage: vi.fn(), onError: vi.fn(), onUnauthorized: vi.fn() };
    const monitor = monitorAccessLogs("secret", query, callbacks);
    const stream = FakeEventSource.instances[0];
    expect(stream.url).toContain("access_token=secret");
    expect(fetchMock).not.toHaveBeenCalled();
    stream.emit("ready");
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    stream.emit("risk-update");
    finish(page());
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(callbacks.onPage).toHaveBeenLastCalledWith(expect.objectContaining({ logs: [expect.objectContaining({ riskScore: 0.8 })] }));
    monitor.stop();
    expect(stream.closed).toBe(true);
  });

  it("reloads after a listener outage and reconnects without a new token", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeEventSource);
    const fetchMock = vi.fn().mockResolvedValue(page());
    vi.stubGlobal("fetch", fetchMock);
    const callbacks = { onConnection: vi.fn(), onLoading: vi.fn(), onPage: vi.fn(), onError: vi.fn(), onUnauthorized: vi.fn() };
    const monitor = monitorAccessLogs("secret", query, callbacks);
    const first = FakeEventSource.instances[0];
    first.emit("ready");
    await vi.advanceTimersByTimeAsync(200);
    first.emit("resync");
    expect(first.closed).toBe(true);
    expect(callbacks.onConnection).toHaveBeenLastCalledWith("reconnecting");
    await vi.advanceTimersByTimeAsync(10_000);
    const second = FakeEventSource.instances[1];
    expect(second.url).toContain("access_token=secret");
    second.emit("ready");
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    monitor.stop();
    expect(second.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it("ends the session when the stream or snapshot reports revoked access", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    const callbacks = { onConnection: vi.fn(), onLoading: vi.fn(), onPage: vi.fn(), onError: vi.fn(), onUnauthorized: vi.fn() };
    const first = monitorAccessLogs("token", query, callbacks);
    FakeEventSource.instances[0].emit("session-ended");
    expect(callbacks.onUnauthorized).toHaveBeenCalledTimes(1);
    first.stop();
    const second = monitorAccessLogs("token", query, callbacks);
    FakeEventSource.instances[1].emit("ready");
    await vi.advanceTimersByTimeAsync(200);
    expect(callbacks.onUnauthorized).toHaveBeenCalledTimes(2);
    second.stop();
  });

  it("ignores an in-flight response after leaving the page", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeEventSource);
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => new Promise<Response>((resolve) => { finish = resolve; })));
    const callbacks = { onConnection: vi.fn(), onLoading: vi.fn(), onPage: vi.fn(), onError: vi.fn(), onUnauthorized: vi.fn() };
    const monitor = monitorAccessLogs("token", query, callbacks);
    FakeEventSource.instances[0].emit("ready");
    await vi.advanceTimersByTimeAsync(200);
    monitor.stop();
    finish(page());
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.onPage).not.toHaveBeenCalled();
  });
});
