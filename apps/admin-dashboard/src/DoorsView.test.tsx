/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DoorsView } from "./DoorsView";

const door = { id: "3f44d780-d114-46ed-8d3d-10c0c086a87b", name: "Lab", location: "Floor 1", deviceId: "ACD-0001", status: "active" };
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
