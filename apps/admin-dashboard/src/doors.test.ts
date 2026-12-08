import { afterEach, describe, expect, it, vi } from "vitest";
import { deactivateDoor, listDoors, updateDoor } from "./doors";

const door = { id: "3f44d780-d114-46ed-8d3d-10c0c086a87b", name: "Lab", location: "Floor 1", deviceId: "ACD-0001", status: "active" };

afterEach(() => vi.unstubAllGlobals());

describe("doors API", () => {
  it("sends search and status with the cursor, and preserves maintenance status", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ ...door, status: "maintenance" }], page: { nextCursor: "next" },
    })));
    vi.stubGlobal("fetch", fetchMock);
    expect(await listDoors("token", { search: "Lab %", status: "maintenance", cursor: "previous" })).toEqual({
      doors: [{ ...door, status: "maintenance" }], nextCursor: "next",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/doors?limit=50&q=Lab+%25&status=maintenance&cursor=previous",
      expect.objectContaining({ headers: { Authorization: "Bearer token" } }),
    );
  });

  it("reports invalid update responses and interrupted deactivation as unknown outcomes", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("{}", { status: 200 }))
      .mockRejectedValueOnce(new TypeError("network error")));
    await expect(updateDoor("token", door.id, { name: "Lab 2" })).rejects.toMatchObject({ outcomeUnknown: true });
    await expect(deactivateDoor("token", door.id)).rejects.toMatchObject({ outcomeUnknown: true });
  });

  it("rejects malformed lists and propagates authorization errors", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [door], page: {} })))
      .mockResolvedValueOnce(new Response(null, { status: 401 })));
    await expect(listDoors("token", { search: "", status: "", cursor: null })).rejects.toThrow("invalid door list");
    await expect(deactivateDoor("token", door.id)).rejects.toMatchObject({ status: 401 });
  });
});
