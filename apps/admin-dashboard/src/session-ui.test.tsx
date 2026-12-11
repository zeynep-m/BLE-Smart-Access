// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./main";
import { login, logout, refresh, restore } from "./auth";

const view = vi.hoisted(() => ({ unauthorized: () => {} }));
vi.mock("./auth", () => ({
  login: vi.fn(),
  logout: vi.fn(),
  refresh: vi.fn(),
  restore: vi.fn(),
  isCurrentSession: () => true,
  listenForSessionChanges: () => () => {},
}));
vi.mock("./UsersView", () => ({
  UsersView: ({ token, onUnauthorized }: { token: string; onUnauthorized: (token: string) => void }) => {
    view.unauthorized = () => onUnauthorized(token);
    return <span>{token}</span>;
  },
}));
vi.mock("./DashboardView", () => ({ DashboardView: () => null }));
vi.mock("./DoorsView", () => ({ DoorsView: () => null }));
vi.mock("./PermissionsView", () => ({ PermissionsView: () => null }));
vi.mock("./AccessRecordsView", () => ({ AccessRecordsView: () => null }));
vi.mock("./AssistantView", () => ({ AssistantView: () => null }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe("dashboard session lifecycle", () => {
  it("waits for a refresh before logging out with the new token", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const session = {
      accessToken: "old-token",
      expiresAt: now + 120_000,
      generation: "generation",
      user: { email: "admin@example.com", fullName: "Admin" },
    };
    const next = { ...session, accessToken: "new-token", expiresAt: now + 900_000 };
    let finishRefresh!: (value: typeof next) => void;
    vi.mocked(restore).mockResolvedValue(null);
    vi.mocked(login).mockResolvedValue(session);
    vi.mocked(refresh).mockReturnValue(new Promise((resolve) => { finishRefresh = resolve; }));
    vi.mocked(logout).mockResolvedValue();

    await act(async () => { render(<StrictMode><App /></StrictMode>); });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "admin@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Log in" })); });
    expect(screen.getByText("old-token")).toBeTruthy();

    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Log out" })); });
    expect(logout).not.toHaveBeenCalled();
    await act(async () => { finishRefresh(next); });
    expect(logout).toHaveBeenCalledWith("new-token", "generation");
    expect(screen.getByRole("button", { name: "Log in" })).toBeTruthy();
  });

  it("ignores an unauthorized response from a token that was already refreshed", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const session = {
      accessToken: "old-token",
      expiresAt: now + 120_000,
      generation: "generation",
      user: { email: "admin@example.com", fullName: "Admin" },
    };
    vi.mocked(restore).mockResolvedValue(session);
    vi.mocked(refresh).mockResolvedValue({ ...session, accessToken: "new-token", expiresAt: now + 900_000 });
    await act(async () => { render(<StrictMode><App /></StrictMode>); });
    const staleResponse = view.unauthorized;
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByText("new-token")).toBeTruthy();
    await act(async () => { staleResponse(); });
    expect(screen.getByText("new-token")).toBeTruthy();
  });

  it("refreshes after an expired-token response even if the timer was delayed", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const session = {
      accessToken: "old-token",
      expiresAt: now + 120_000,
      generation: "generation",
      user: { email: "admin@example.com", fullName: "Admin" },
    };
    let finishRefresh!: (value: typeof session) => void;
    vi.mocked(restore).mockResolvedValue(session);
    vi.mocked(refresh).mockReturnValue(new Promise((resolve) => { finishRefresh = resolve; }));
    await act(async () => { render(<App />); });
    vi.setSystemTime(now + 130_000);
    await act(async () => { view.unauthorized(); view.unauthorized(); });
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => { finishRefresh({ ...session, accessToken: "new-token", expiresAt: now + 900_000 }); });
    expect(screen.getByText("new-token")).toBeTruthy();
  });

  it("does not refresh an unexpected unauthorized response from a valid token", async () => {
    vi.useFakeTimers();
    const session = {
      accessToken: "old-token",
      expiresAt: Date.now() + 900_000,
      generation: "generation",
      user: { email: "admin@example.com", fullName: "Admin" },
    };
    vi.mocked(restore).mockResolvedValue(session);
    await act(async () => { render(<App />); });
    await act(async () => { view.unauthorized(); });
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Log in" })).toBeTruthy();
  });

  it("resumes expiry handling after an unsuccessful logout", async () => {
    vi.useFakeTimers();
    const session = {
      accessToken: "old-token",
      expiresAt: Date.now() + 120_000,
      user: { email: "admin@example.com", fullName: "Admin" },
    };
    let failLogout!: (error: Error) => void;
    vi.mocked(restore).mockResolvedValue(session);
    vi.mocked(logout).mockReturnValue(new Promise((_resolve, reject) => { failLogout = reject; }));
    await act(async () => { render(<App />); });
    await act(async () => { vi.advanceTimersByTime(110_000); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Log out" })); });
    await act(async () => { vi.advanceTimersByTime(20_000); });
    await act(async () => { failLogout(new Error("Cannot confirm logout")); });
    await act(async () => { vi.advanceTimersByTime(0); });
    expect(screen.getByRole("button", { name: "Log in" })).toBeTruthy();
  });

  it("reports a failed logout even if a request is unauthorized while logout is pending", async () => {
    const session = {
      accessToken: "old-token",
      expiresAt: Date.now() + 900_000,
      generation: "generation",
      user: { email: "admin@example.com", fullName: "Admin" },
    };
    let failLogout!: (error: Error) => void;
    vi.mocked(restore).mockResolvedValue(session);
    vi.mocked(logout).mockReturnValue(new Promise((_resolve, reject) => { failLogout = reject; }));
    await act(async () => { render(<App />); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Log out" })); });
    await act(async () => { view.unauthorized(); });
    await act(async () => { failLogout(new Error("Cannot confirm logout")); });
    expect(screen.getByRole("alert").textContent).toBe("Cannot confirm logout");
    expect(screen.getByText("old-token")).toBeTruthy();
  });
});
