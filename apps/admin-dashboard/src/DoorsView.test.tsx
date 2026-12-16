/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DoorsView } from "./DoorsView";
import { heldNavigation } from "./navigationGuard";

const door = {
  id: "3f44d780-d114-46ed-8d3d-10c0c086a87b", name: "Lab", location: "Floor 1", deviceId: "ACD-0001", deviceActive: true, status: "active",
  offlineMode: "enabled", rssiThreshold: -70, failMode: "fail_secure",
};
const originalShow = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
const list = () => new Response(JSON.stringify({ data: [door], page: { nextCursor: null } }));

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function (this: HTMLDialogElement) { this.setAttribute("open", ""); } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function (this: HTMLDialogElement) { this.removeAttribute("open"); } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (originalShow) Object.defineProperty(HTMLDialogElement.prototype, "showModal", originalShow);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  if (originalClose) Object.defineProperty(HTMLDialogElement.prototype, "close", originalClose);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

describe("DoorsView", () => {
  it("registers a door and keeps the one-time door key open until it is stored", async () => {
    const key = "ab".repeat(32);
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      if (init.method === "POST") return Promise.resolve(Response.json({ ...door, id: "6c1f7a52-4c1e-4b39-9a51-3b7c0e2f1d10", name: "Lab 2", deviceId: "ACD-0002", bleId: 12, doorKey: key }, { status: 201 }));
      return Promise.resolve(list());
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DoorsView token="token" canEdit onUnauthorized={vi.fn()} />);
    await screen.findByText("Lab");
    fireEvent.click(screen.getByRole("button", { name: "+ Add door" }));
    const form = screen.getByRole("dialog", { name: "Add door" });
    fireEvent.change(within(form).getByLabelText("Name *"), { target: { value: "Lab 2" } });
    fireEvent.change(within(form).getByLabelText("Device ID *"), { target: { value: "acd-12" } });
    fireEvent.click(within(form).getByRole("button", { name: "Register door" }));
    expect(within(form).getByRole("alert").textContent).toContain("ACD-0001");
    expect(fetchMock.mock.calls.filter((call) => call[1].method === "POST")).toHaveLength(0);
    fireEvent.change(within(form).getByLabelText("Device ID *"), { target: { value: "acd-0002" } });
    fireEvent.click(within(form).getByRole("button", { name: "Register door" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/v1/doors", expect.objectContaining({
      method: "POST", body: JSON.stringify({ name: "Lab 2", deviceId: "ACD-0002", offlineMode: "enabled", rssiThreshold: -70 }),
    })));
    const shown = await screen.findByRole("alertdialog", { name: "Door registered" });
    expect((within(shown).getByLabelText("Door key") as HTMLInputElement).value).toBe(key);
    expect((within(shown).getByLabelText("Door bleId") as HTMLInputElement).value).toBe("12");
    expect((within(shown).getByLabelText("Firmware device_ref") as HTMLInputElement).value).toBe("2");
    expect(heldNavigation()).toBe("#doors");
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    const done = within(shown).getByRole("button", { name: "Done" }) as HTMLButtonElement;
    expect(done.disabled).toBe(true);
    fireEvent.click(within(shown).getByLabelText(/I have stored the door key/));
    fireEvent.click(done);
    await waitFor(() => expect(screen.queryByRole("alertdialog", { name: "Door registered" })).toBeNull());
    expect(screen.getByText("✓ Door registered.")).toBeTruthy();
    expect(heldNavigation()).toBeNull();
    const after = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });

  it("keeps Deactivate for an inactive door whose device is still active", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ ...door, status: "disabled", deviceActive: true }], page: { nextCursor: null },
    })));
    vi.stubGlobal("fetch", fetchMock);
    render(<DoorsView token="token" canEdit onUnauthorized={vi.fn()} />);
    const row = (await screen.findByText("Lab")).closest("tr");
    if (!row) throw new Error("Door row not found");
    expect(within(row).getByText("Inactive", { exact: false })).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Deactivate" }));
    expect(screen.getByRole("alertdialog", { name: "Deactivate door?" })).toBeTruthy();
  });

  it("offers Activate with a new device ID once the door and its device are off", async () => {
    const revoked = { ...door, status: "disabled", deviceActive: false };
    let listRequests = 0;
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      if (init.method === "GET") {
        listRequests += 1;
        return Promise.resolve(new Response(JSON.stringify({ data: [listRequests === 1 ? revoked : { ...door, deviceId: "ACD-0002" }], page: { nextCursor: null } })));
      }
      return Promise.resolve(new Response(JSON.stringify({ ...door, deviceId: "ACD-0002" })));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DoorsView token="token" canEdit onUnauthorized={vi.fn()} />);
    const row = (await screen.findByText("Lab")).closest("tr");
    if (!row) throw new Error("Door row not found");
    expect(within(row).queryByRole("button", { name: "Deactivate" })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Activate" }));
    const dialog = screen.getByRole("dialog", { name: "Activate door?" });
    const input = within(dialog).getByRole("textbox", { name: "New device ID *" });
    const submit = within(dialog).getByRole("button", { name: "Activate door" });

    fireEvent.change(input, { target: { value: "device 2" } });
    fireEvent.click(submit);
    expect(within(dialog).getByRole("alert").textContent).toContain("ACD-0001");
    fireEvent.change(input, { target: { value: "acd-0001" } });
    fireEvent.click(submit);
    expect(within(dialog).getByRole("alert").textContent).toContain("cannot be reused");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.change(input, { target: { value: "ACD-0002" } });
    fireEvent.click(submit);
    expect(await screen.findByText(/Door activated\./)).toBeTruthy();
    const patch = fetchMock.mock.calls.find(([, init]) => init.method === "PATCH");
    expect(JSON.parse(patch?.[1].body as string)).toEqual({ status: "active", deviceId: "ACD-0002" });
  });

  it("explains that a registered device ID cannot be reused", async () => {
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => init.method === "GET"
      ? Promise.resolve(new Response(JSON.stringify({ data: [{ ...door, status: "disabled", deviceActive: false }], page: { nextCursor: null } })))
      : Promise.resolve(new Response(JSON.stringify({ error: { code: "CONFLICT" } }), { status: 409 })));
    vi.stubGlobal("fetch", fetchMock);
    render(<DoorsView token="token" canEdit onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Activate" }));
    const dialog = screen.getByRole("dialog", { name: "Activate door?" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "New device ID *" }), { target: { value: "ACD-0009" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Activate door" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("already registered");
  });

  it.each(["save", "deactivate", "uncertain"] as const)("returns focus to Refresh after %s while the list reloads", async (action) => {
    let resolveReload: (value: Response) => void = () => { throw new Error("Reload was not started"); };
    let listRequests = 0;
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      if (init.method === "GET") {
        listRequests += 1;
        if (listRequests === 1) return Promise.resolve(list());
        return new Promise<Response>((resolve) => { resolveReload = resolve; });
      }
      if (action === "uncertain") return Promise.reject(new TypeError("network error"));
      if (init.method === "PATCH") return Promise.resolve(new Response(JSON.stringify({ ...door, name: "New lab" })));
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DoorsView token="token" canEdit onUnauthorized={vi.fn()} />);
    await screen.findByText("Lab");
    if (action === "save") {
      const edit = screen.getByRole("button", { name: "Edit" });
      edit.focus();
      fireEvent.click(edit);
      fireEvent.change(screen.getByLabelText("Name *"), { target: { value: "New lab" } });
      fireEvent.click(screen.getByRole("button", { name: "Save door" }));
    } else {
      const deactivate = screen.getByRole("button", { name: "Deactivate" });
      deactivate.focus();
      fireEvent.click(deactivate);
      const dialog = screen.getByRole("alertdialog", { name: "Deactivate door?" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Deactivate" }));
      if (action === "uncertain") {
        fireEvent.click(await within(dialog).findByRole("button", { name: "Close and refresh" }));
      }
    }
    await waitFor(() => expect(listRequests).toBe(2));
    expect(screen.queryByText("Lab")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Refresh" }));
    await act(async () => { resolveReload(list()); });
    expect(await screen.findByText("Lab")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Refresh" }));
  });

  it("filters via the server and hides write actions in Viewer preview", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(list()));
    vi.stubGlobal("fetch", fetchMock);
    render(<DoorsView token="token" canEdit={false} onUnauthorized={vi.fn()} />);
    expect(await screen.findByText("Lab")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Deactivate" })).toBeNull();
    expect(screen.queryByRole("button", { name: "+ Add door" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Search doors by ID, name or location"), { target: { value: "Floor" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "maintenance" } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/doors?limit=50&q=Floor&status=maintenance", expect.anything(),
    ));
  });

  it("sends only changed fields and confirms deactivation with a safety warning", async () => {
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      if (init.method === "PATCH") return Promise.resolve(new Response(JSON.stringify({ ...door, name: "New lab" })));
      if (init.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(list());
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DoorsView token="token" canEdit onUnauthorized={vi.fn()} />);
    await screen.findByText("Lab");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Name *"), { target: { value: "New lab" } });
    fireEvent.click(screen.getByRole("button", { name: "Save door" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      `/api/v1/doors/${door.id}`, expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: "New lab" }) }),
    ));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit door" })).toBeNull());
    fireEvent.click(await screen.findByRole("button", { name: "Deactivate" }));
    const dialog = screen.getByRole("alertdialog", { name: "Deactivate door?" });
    expect(within(dialog).getByText(/may not immediately reach an offline door/)).toBeTruthy();
    expect(fetchMock.mock.calls.filter((call) => call[1].method === "DELETE")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Deactivate" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      `/api/v1/doors/${door.id}`, expect.objectContaining({ method: "DELETE" }),
    ));
  });

  it("shows each door's offline access and edits offline mode and the signal threshold", async () => {
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) =>
      init.method === "PATCH"
        ? Promise.resolve(Response.json({ ...door, offlineMode: "disabled", rssiThreshold: -60 }))
        : Promise.resolve(list()));
    vi.stubGlobal("fetch", fetchMock);
    render(<DoorsView token="token" canEdit onUnauthorized={vi.fn()} />);
    const row = (await screen.findByText("Lab")).closest("tr");
    if (!row) throw new Error("Door row not found");
    expect(within(row).getByText("Allowed, flagged for review")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = screen.getByRole("dialog", { name: "Edit door" });
    expect(within(dialog).getByText(/Doors cannot sync yet/)).toBeTruthy();
    expect((within(dialog).getByLabelText("Power-loss behaviour") as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Offline mode"), { target: { value: "disabled" } });
    fireEvent.change(within(dialog).getByLabelText("Signal threshold (dBm)"), { target: { value: "-60" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save door" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/v1/doors/${door.id}`, expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ offlineMode: "disabled", rssiThreshold: -60 }),
    })));
  });

  it.each(["-101", "5", "-70.5", "", "abc"])("does not save a signal threshold of %j", async (value) => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(list()));
    vi.stubGlobal("fetch", fetchMock);
    render(<DoorsView token="token" canEdit onUnauthorized={vi.fn()} />);
    await screen.findByText("Lab");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Signal threshold (dBm)"), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Save door" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Signal threshold must be a whole number");
    expect(fetchMock.mock.calls.filter((call) => call[1].method === "PATCH")).toHaveLength(0);
  });

  it("prevents a retry after an uncertain deactivation until the list is refreshed", async () => {
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) =>
      init.method === "DELETE" ? Promise.reject(new TypeError("network error")) : Promise.resolve(list()));
    vi.stubGlobal("fetch", fetchMock);
    render(<DoorsView token="token" canEdit onUnauthorized={vi.fn()} />);
    await screen.findByText("Lab");
    fireEvent.click(screen.getByRole("button", { name: "Deactivate" }));
    const dialog = screen.getByRole("alertdialog", { name: "Deactivate door?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Deactivate" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("may have succeeded");
    await waitFor(() => expect((within(dialog).getByRole("button", { name: "Deactivate" }) as HTMLButtonElement).disabled).toBe(true));
    fireEvent.click(within(dialog).getByRole("button", { name: "Close and refresh" }));
    await waitFor(() => expect(fetchMock.mock.calls.filter((call) => call[1].method === "GET").length).toBeGreaterThan(1));
  });
});
