import { afterEach, describe, expect, it, vi } from "vitest";
import { activateDoor, deactivateDoor, listDoors, updateDoor } from "./doors";

const door = {
  id: "3f44d780-d114-46ed-8d3d-10c0c086a87b", name: "Lab", location: "Floor 1", deviceId: "ACD-0001", deviceActive: true, status: "active",
  offlineMode: "enabled", rssiThreshold: -70, failMode: "fail_secure",
};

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

  it("rejects doors whose settings are missing or out of range", async () => {
    for (const bad of [
      { offlineMode: undefined }, { offlineMode: "allow" }, { rssiThreshold: -101 }, { rssiThreshold: 1 },
      { rssiThreshold: -70.5 }, { rssiThreshold: "-70" }, { failMode: "open" },
      { deviceActive: undefined }, { deviceActive: "true" },
    ]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ data: [{ ...door, ...bad }], page: { nextCursor: null } })));
      await expect(listDoors("token", { search: "", status: "", cursor: null }), JSON.stringify(bad)).rejects.toThrow("invalid door");
    }
  });

  it("activates a door with a new device and explains a reused device ID", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ ...door, deviceId: "ACD-0002" }));
    vi.stubGlobal("fetch", fetchMock);
    await activateDoor("token", door.id, "ACD-0002");
    expect(fetchMock.mock.calls[0][1].method).toBe("PATCH");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ status: "active", deviceId: "ACD-0002" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 409 })));
    await expect(activateDoor("token", door.id, "ACD-0001")).rejects.toThrow("cannot be reused");
  });

  it("sends offline mode and the signal threshold in a door update", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ ...door, offlineMode: "disabled", rssiThreshold: -60 }));
    vi.stubGlobal("fetch", fetchMock);
    await updateDoor("token", door.id, { offlineMode: "disabled", rssiThreshold: -60 });
    expect(fetchMock).toHaveBeenCalledWith(`/api/v1/doors/${door.id}`, expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ offlineMode: "disabled", rssiThreshold: -60 }),
    }));
  });

  it("rejects malformed lists and propagates authorization errors", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [door], page: {} })))
      .mockResolvedValueOnce(new Response(null, { status: 401 })));
    await expect(listDoors("token", { search: "", status: "", cursor: null })).rejects.toThrow("invalid door list");
    await expect(deactivateDoor("token", door.id)).rejects.toMatchObject({ status: 401 });
  });
});
