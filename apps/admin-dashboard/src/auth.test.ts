// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { login, logout } from "./auth";

const response = {
  accessToken: "access-token",
  refreshToken: "refresh-token",
  expiresIn: 900,
  user: { email: "admin@example.com", fullName: "Ada Admin", role: "admin", status: "active" },
};

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("dashboard authentication", () => {
  it("sends a dashboard login and keeps only the access session", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(response)));
    vi.stubGlobal("fetch", fetchMock);

    await expect(login("admin@example.com", "password")).resolves.toEqual({
      accessToken: "access-token",
      expiresAt: Date.now() + 900_000,
      user: { email: "admin@example.com", fullName: "Ada Admin" },
    });

    expect(fetchMock).toHaveBeenCalledWith("/api/v1/auth/login", expect.objectContaining({
      method: "POST",
      credentials: "same-origin",
      body: JSON.stringify({ email: "admin@example.com", password: "password", client: "dashboard" }),
    }));
  });

  it.each([
    [401, "Incorrect email or password."],
    [403, "Only administrators can sign in to the dashboard."],
    [429, "Too many sign-in attempts. Try again later."],
    [500, "Sign-in failed. Please try again."],
  ])("reports a %s login failure", async (status, message) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
    await expect(login("admin@example.com", "password")).rejects.toThrow(message);
  });

  it("rejects malformed or non-admin login responses", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("not JSON"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...response, user: { ...response.user, role: "user" } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...response, expiresIn: 0 })));
    vi.stubGlobal("fetch", fetchMock);
    for (let i = 0; i < 3; i++) {
      await expect(login("admin@example.com", "password")).rejects.toThrow("invalid sign-in response");
    }
  });

  it("reports network failures instead of signing in", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
    await expect(login("admin@example.com", "password")).rejects.toThrow("Cannot reach the server");
  });

  it("sends the access token on logout and reports failures", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockRejectedValueOnce(new Error("network down"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(logout("access-token")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/auth/logout", expect.objectContaining({
      method: "POST",
      headers: { Authorization: "Bearer access-token" },
      credentials: "same-origin",
    }));
    await expect(logout("access-token")).rejects.toThrow("could not be confirmed");
    await expect(logout("access-token")).rejects.toThrow("Cannot reach the server");
  });
});
