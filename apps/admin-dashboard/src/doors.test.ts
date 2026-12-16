import { afterEach, describe, expect, it, vi } from "vitest";
import { activateDoor, createDoor, deactivateDoor, listDoors, updateDoor } from "./doors";

const door = {
  id: "3f44d780-d114-46ed-8d3d-10c0c086a87b", name: "Lab", location: "Floor 1", deviceId: "ACD-0001", deviceActive: true, status: "active",
  offlineMode: "enabled", rssiThreshold: -70, failMode: "fail_secure",
};

afterEach(() => vi.unstubAllGlobals());

describe("doors API", () => {
  it("registers a door and returns the provisioning values once", async () => {
    const key = "AB".repeat(32);
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ ...door, bleId: 7, doorKey: key }, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const input = { name: "Lab", deviceId: "ACD-0001", offlineMode: "enabled" as const, rssiThreshold: -70 };
    expect(await createDoor("token", input)).toEqual({ door, bleId: 7, doorKey: key.toLowerCase() });
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/doors", expect.objectContaining({ method: "POST", body: JSON.stringify(input) }));
  });

  it("explains registration failures and treats an unreadable key as an unknown outcome", async () => {
    const input = { name: "Lab", deviceId: "ACD-0001", offlineMode: "enabled" as const, rssiThreshold: -70 };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 409 })));
    await expect(createDoor("token", input)).rejects.toThrow("already registered");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 503 })));
    await expect(createDoor("token", input)).rejects.toMatchObject({ status: 503, outcomeUnknown: false });
    for (const bad of [{ doorKey: "abc" }, { doorKey: undefined }, { bleId: 0 }, { bleId: -1 }, { bleId: undefined }]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ...door, bleId: 7, doorKey: "ab".repeat(32), ...bad }, { status: 201 })));
      await expect(createDoor("token", input), JSON.stringify(bad)).rejects.toMatchObject({ outcomeUnknown: true });
    }
  });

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
