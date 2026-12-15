/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DoorsView } from "./DoorsView";
import { PermissionsView } from "./PermissionsView";
import { UsersView } from "./UsersView";

const userId = "3f44d780-d114-46ed-8d3d-10c0c086a87b";
const doorId = "4f44d780-d114-46ed-8d3d-10c0c086a87b";
const permissionId = "5f44d780-d114-46ed-8d3d-10c0c086a87b";
const originalShow = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");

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

describe("rejected dashboard writes", () => {
  it.each([
    { View: UsersView, action: "Deactivate", title: "Deactivate user?", row: { id: userId, fullName: "Ada", email: "ada@example.test", role: "user", status: "active" } },
    { View: DoorsView, action: "Deactivate", title: "Deactivate door?", row: { id: doorId, name: "Lab", location: "Floor 1", deviceId: null, deviceActive: false, status: "active", offlineMode: "enabled", rssiThreshold: -70, failMode: "fail_secure" } },
    { View: PermissionsView, action: "Revoke", title: "Revoke access?", row: { id: permissionId, userId, doorId, validFrom: null, validUntil: null, schedule: null } },
  ])("shows an explicit retry message for $title after a 401", async ({ View, action, title, row }) => {
    let writes = 0;
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      if (init.method === "GET") return Promise.resolve(new Response(JSON.stringify({ data: [row], page: { nextCursor: null } })));
      writes++;
      return Promise.resolve(new Response(null, { status: writes === 1 ? 401 : 204 }));
    });
    const onUnauthorized = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<View token="old-token" canEdit onUnauthorized={onUnauthorized} />);
    fireEvent.click(await screen.findByRole("button", { name: action }));
    const dialog = screen.getByRole("alertdialog", { name: title });
    fireEvent.click(within(dialog).getByRole("button", { name: action }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/not saved.*try again/i);
    expect(onUnauthorized).toHaveBeenCalledWith("old-token");

    rerender(<View token="new-token" canEdit onUnauthorized={onUnauthorized} />);
    expect(within(dialog).getByRole("alert")).toBeTruthy();
    expect(writes).toBe(1);
    fireEvent.click(within(dialog).getByRole("button", { name: action }));
    await waitFor(() => expect(writes).toBe(2));
    const retry = fetchMock.mock.calls.filter((call) => call[1].method !== "GET")[1];
    expect(retry[1].headers.Authorization).toBe("Bearer new-token");
  });
});
