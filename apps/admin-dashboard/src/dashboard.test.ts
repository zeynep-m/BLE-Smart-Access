import { afterEach, describe, expect, it, vi } from "vitest";
import { getDashboardSummary } from "./dashboard";

const summary = { activeUsers: 5, activeDoors: 3, activePermissions: 2, records: 4, granted: 3, denied: 1 };
afterEach(() => vi.unstubAllGlobals());

describe("dashboard summary", () => {
  it("requests the local calendar day using a bearer token", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(summary)));
    vi.stubGlobal("fetch", fetchMock);
    expect(await getDashboardSummary("token", undefined, new Date("2026-03-08T12:00:00"))).toEqual(summary);
    const [url, options] = fetchMock.mock.calls[0];
    const params = new URL(url, "http://localhost").searchParams;
    expect(params.get("from")).toBe(new Date("2026-03-08T00:00:00").toISOString());
    expect(params.get("to")).toBe(new Date("2026-03-09T00:00:00").toISOString());
    expect(options).toMatchObject({ headers: { Authorization: "Bearer token" }, credentials: "same-origin" });
  });

  it("rejects malformed or inconsistent counts and reports authorization errors", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...summary, records: 1 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...summary, activeUsers: -1 })))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 })));
    await expect(getDashboardSummary("token")).rejects.toThrow("invalid dashboard summary");
    await expect(getDashboardSummary("token")).rejects.toThrow("invalid dashboard summary");
    await expect(getDashboardSummary("token")).rejects.toMatchObject({ status: 401 });
    await expect(getDashboardSummary("token")).rejects.toMatchObject({ status: 403 });
  });
});
