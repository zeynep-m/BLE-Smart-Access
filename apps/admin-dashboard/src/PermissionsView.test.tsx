/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionsView } from "./PermissionsView";

const user = { id: "3f44d780-d114-46ed-8d3d-10c0c086a87b", fullName: "Ada", email: "ada@example.test", role: "user", status: "active" };
const door = {
  id: "4f44d780-d114-46ed-8d3d-10c0c086a87b", name: "Lab", location: "Floor 1", deviceId: null, deviceActive: false, status: "active",
  offlineMode: "enabled", rssiThreshold: -70, failMode: "fail_secure",
};
const originalShow = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
const page = (data: unknown[]) => new Response(JSON.stringify({ data, page: { nextCursor: null } }));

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

describe("PermissionsView assign form", () => {
  it("clears the validation message once a field changes", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => {
      if (url.startsWith("/api/v1/users")) return Promise.resolve(page([user]));
      if (url.startsWith("/api/v1/doors")) return Promise.resolve(page([door]));
      return Promise.resolve(page([]));
    }));
    render(<PermissionsView token="token" canEdit onUnauthorized={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "+ Assign access" }));
    await screen.findByRole("option", { name: `Ada (${user.id})` });

    fireEvent.click(screen.getByRole("button", { name: "Save permission" }));
    expect(screen.getByText(/Choose a user, door, and valid local start and end times/)).toBeTruthy();

    fireEvent.change(screen.getByRole("combobox", { name: "User *" }), { target: { value: user.id } });
    expect(screen.queryByText(/Choose a user, door, and valid local start and end times/)).toBeNull();
  });
});
