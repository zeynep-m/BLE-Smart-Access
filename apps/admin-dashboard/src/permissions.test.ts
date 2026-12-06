import { afterEach, describe, expect, it, vi } from "vitest";
import { createPermission, listDoors, listPermissions, localDateTime, revokePermission } from "./permissions";

const userId = "6f1d0c2e-8a3b-4c1e-9d7a-2b5e4f6a8c01";
const doorId = "6f1d0c2e-8a3b-4c1e-9d7a-2b5e4f6a8c02";
const id = "6f1d0c2e-8a3b-4c1e-9d7a-2b5e4f6a8c03";
const permission = { id, userId, doorId, validFrom: "2026-12-01T10:00:00Z", validUntil: null, schedule: null };
const input = { userId, doorId, validFrom: "2026-12-01T10:00:00Z", validUntil: "2026-12-02T10:00:00Z" };

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("permissions API", () => {
  it("requests filtered pages using opaque cursors and validates the data", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      data: [permission], page: { nextCursor: "next+cursor" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(listPermissions("token", { userId, doorId, cursor: "old+cursor" }))
      .resolves.toEqual({ permissions: [permission], nextCursor: "next+cursor" });
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/v1/permissions?limit=50&userId=${userId}&doorId=${doorId}&cursor=old%2Bcursor`,
      expect.objectContaining({ method: "GET", headers: { Authorization: "Bearer token" } }),
    );
  });

  it("loads real paginated doors and rejects malformed permissions or pages", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [{ id: doorId, name: "Door", status: "active" }], page: { nextCursor: null } }))
      .mockResolvedValueOnce(Response.json({ data: [{ ...permission, schedule: {} }], page: { nextCursor: null } }))
      .mockResolvedValueOnce(Response.json({ data: [], page: {} }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(listDoors("token", null)).resolves.toEqual({ doors: [{ id: doorId, name: "Door", status: "active" }], nextCursor: null });
    await expect(listPermissions("token", { userId: "", doorId: "", cursor: null })).rejects.toThrow("invalid permission schedule");
    await expect(listDoors("token", null)).rejects.toThrow("invalid list");
  });

  it("sends grant and revoke requests, without claiming door sync", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(permission, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    await createPermission("token", input);
    await revokePermission("token", id);
    expect(fetchMock.mock.calls[0]).toEqual(["/api/v1/permissions", expect.objectContaining({ method: "POST", body: JSON.stringify(input) })]);
    expect(fetchMock.mock.calls[1]).toEqual([`/api/v1/permissions/${id}`, expect.objectContaining({ method: "DELETE" })]);
  });

  it("surfaces authentication, conflicts, and unknown write outcomes", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(new Response("bad json", { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(listDoors("token", null)).rejects.toMatchObject({ status: 401 });
    await expect(createPermission("token", input)).rejects.toMatchObject({ status: 409, outcomeUnknown: false });
    for (let i = 0; i < 3; i++) {
      await expect(createPermission("token", input)).rejects.toMatchObject({ outcomeUnknown: true, message: expect.stringContaining("may have succeeded") });
    }
  });

  it("rejects local times skipped by daylight saving", () => {
    vi.stubEnv("TZ", "America/New_York");
    expect(localDateTime("2026-03-08T02:30")).toBeNull();
    expect(localDateTime("2026-03-08T03:30")?.toISOString()).toBe("2026-03-08T07:30:00.000Z");
  });
});
