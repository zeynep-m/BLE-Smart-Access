/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DoorsView } from "./DoorsView";

const door = {
  id: "3f44d780-d114-46ed-8d3d-10c0c086a87b", name: "Lab", location: "Floor 1", deviceId: "ACD-0001", status: "active",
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
  it("allows administrators to deactivate an inactive door", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ ...door, status: "disabled" }], page: { nextCursor: null },
    })));
    vi.stubGlobal("fetch", fetchMock);
    render(<DoorsView token="token" canEdit onUnauthorized={vi.fn()} />);
    const row = (await screen.findByText("Lab")).closest("tr");
    if (!row) throw new Error("Door row not found");
    expect(within(row).getByText("Inactive", { exact: false })).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Deactivate" }));
    expect(screen.getByRole("alertdialog", { name: "Deactivate door?" })).toBeTruthy();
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
