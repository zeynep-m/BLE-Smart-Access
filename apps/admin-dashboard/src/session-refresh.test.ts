// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasPendingLogout, isCurrentSession, login, logout, refresh, restore } from "./auth";

function useLocks() {
  let tail: Promise<unknown> = Promise.resolve();
  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, _options: LockOptions, callback: () => Promise<unknown>) => {
        const result = tail.then(callback);
        tail = result.then(() => undefined, () => undefined);
        return result;
      },
    },
  });
}

function token(sid: string, sub = "user-1") {
  return `header.${btoa(JSON.stringify({ sid, sub }))}.signature`;
}

function tokens(sid = "session-1") {
  return new Response(JSON.stringify({
    accessToken: token(sid),
    expiresIn: 900,
    user: { email: "admin@example.com", fullName: "Ada Admin", role: "admin", status: "active" },
  }));
}

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("coordinated dashboard sessions", () => {
  it("preserves another tab's session after a rejected login", async () => {
    useLocks();
    let rejectLogin!: (value: Response) => void;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(tokens())
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { rejectLogin = resolve; }))
      .mockResolvedValueOnce(tokens());
    vi.stubGlobal("fetch", fetchMock);
    const session = await login("admin@example.com", "password");
    const attempt = login("admin@example.com", "wrong-password");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(isCurrentSession(session)).toBe(true);
    const queuedRefresh = refresh(session);
    rejectLogin(new Response(null, { status: 401 }));
    await expect(attempt).rejects.toThrow("Incorrect email or password");
    await expect(queuedRefresh).resolves.toMatchObject({ generation: session.generation });
    expect(isCurrentSession(session)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("invalidates the previous session when a login outcome is uncertain", async () => {
    useLocks();
    const fetchMock = vi.fn().mockResolvedValueOnce(tokens()).mockRejectedValueOnce(new Error("connection lost"));
    vi.stubGlobal("fetch", fetchMock);
    const session = await login("admin@example.com", "password");
    await expect(login("admin@example.com", "password")).rejects.toThrow("could not be confirmed");
    expect(isCurrentSession(session)).toBe(false);
    await expect(refresh(session)).rejects.toThrow();
    await expect(restore()).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("allows explicit sign-in to replace invalid coordination state", async () => {
    useLocks();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(tokens()));
    localStorage.setItem("ble-smart-access-dashboard-auth-state", "{");
    const session = await login("admin@example.com", "password");
    expect(isCurrentSession(session)).toBe(true);
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
  });

  it("does not revive a session left uncertain by an interrupted login", async () => {
    useLocks();
    const fetchMock = vi.fn().mockResolvedValueOnce(tokens()).mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const session = await login("admin@example.com", "password");
    const key = "ble-smart-access-dashboard-auth-state";
    const state = JSON.parse(localStorage.getItem(key)!);
    localStorage.setItem(key, JSON.stringify({ ...state, pending: "login" }));
    await expect(login("admin@example.com", "wrong-password")).rejects.toThrow("Incorrect email or password");
    expect(isCurrentSession(session)).toBe(false);
    await expect(restore()).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["login", "logout"] as const)("releases the auth lock after a stalled %s", async (operation) => {
    useLocks();
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(tokens())
      .mockImplementationOnce((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
        signal = init.signal ?? undefined;
        signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }))
      .mockResolvedValueOnce(tokens("new-session"));
    vi.stubGlobal("fetch", fetchMock);
    const session = await login("admin@example.com", "password");
    const stalled = (operation === "login"
      ? login("admin@example.com", "password")
      : logout(session.accessToken, session.generation)
    ).then(() => "unexpected success", (error: Error) => error.message);
    const queuedRestore = restore().then(() => "no session", (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(signal?.aborted).toBe(true);
    expect(await stalled).toContain("could not be confirmed");
    expect(await queuedRestore).toBe(operation === "login"
      ? "no session"
      : "The previous session operation could not be confirmed. Sign in again.");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(login("admin@example.com", "password")).resolves.toMatchObject({ generation: expect.any(String) });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("serializes concurrent refreshes without persisting an access token", async () => {
    useLocks();
    let releaseFirst!: (value: Response) => void;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(tokens())
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { releaseFirst = resolve; }))
      .mockResolvedValueOnce(tokens());
    vi.stubGlobal("fetch", fetchMock);
    const session = await login("admin@example.com", "password");
    const first = refresh(session);
    const second = refresh(session);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    releaseFirst(tokens());
    await expect(first).resolves.toMatchObject({ generation: session.generation });
    await expect(second).resolves.toMatchObject({ generation: session.generation });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(localStorage)).not.toContain(session.accessToken);
  });

  it("deduplicates restoration and does not restore after logout", async () => {
    useLocks();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(tokens())
      .mockResolvedValueOnce(tokens())
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const session = await login("admin@example.com", "password");
    const first = restore();
    const second = restore();
    expect(first).toBe(second);
    const restored = await first;
    expect(restored).toMatchObject({ generation: session.generation });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await logout(restored!.accessToken, restored!.generation);
    await expect(restore()).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("cancels restoration queued behind another tab and allows a later attempt", async () => {
    useLocks();
    const fetchMock = vi.fn().mockResolvedValueOnce(tokens()).mockResolvedValueOnce(tokens());
    vi.stubGlobal("fetch", fetchMock);
    const session = await login("admin@example.com", "password");
    const request = navigator.locks.request;
    const blocked = vi.fn((_name: string, { signal }: LockOptions) => new Promise<never>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    vi.stubGlobal("navigator", { locks: { request: blocked } });
    vi.useFakeTimers();

    const restoring = restore();
    expect(restore()).toBe(restoring);
    expect(blocked).toHaveBeenCalledWith(expect.any(String), { signal: expect.any(AbortSignal) }, expect.any(Function));
    const rejected = expect(restoring).rejects.toThrow("Another tab is still completing a session operation");
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(isCurrentSession(session)).toBe(true);

    vi.stubGlobal("navigator", { locks: { request } });
    await expect(restore()).resolves.toMatchObject({ generation: session.generation });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("exposes a failed coordinated logout until it is explicitly retried", async () => {
    useLocks();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(tokens())
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const session = await login("admin@example.com", "password");
    await expect(logout(session.accessToken, session.generation)).rejects.toThrow("could not be confirmed");
    expect(hasPendingLogout(session)).toBe(true);
    expect(hasPendingLogout({ ...session, generation: "different-generation" })).toBe(false);
    await expect(refresh(session)).rejects.toThrow("cannot be safely resumed");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await logout(session.accessToken, session.generation);
    expect(hasPendingLogout(session)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps a failed logout retryable when another tab's sign-in is rejected", async () => {
    useLocks();
    let rejectLogin!: (value: Response) => void;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(tokens())
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { rejectLogin = resolve; }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const session = await login("admin@example.com", "password");
    await expect(logout(session.accessToken, session.generation)).rejects.toThrow("could not be confirmed");
    const attempt = login("admin@example.com", "wrong-password");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(isCurrentSession(session)).toBe(true);
    rejectLogin(new Response(null, { status: 401 }));
    await expect(attempt).rejects.toThrow("Incorrect email or password");
    expect(isCurrentSession(session)).toBe(true);
    expect(hasPendingLogout(session)).toBe(true);
    await logout(session.accessToken, session.generation);
    expect(hasPendingLogout(session)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("waits for refresh before logout and cannot restore the logged-out session", async () => {
    useLocks();
    let releaseRefresh!: (value: Response) => void;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(tokens())
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { releaseRefresh = resolve; }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const session = await login("admin@example.com", "password");
    const refreshing = refresh(session);
    const loggingOut = logout(session.accessToken, session.generation);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    releaseRefresh(tokens());
    await refreshing;
    await loggingOut;
    await expect(restore()).resolves.toBeNull();
    expect(fetchMock.mock.calls[2][0]).toBe("/api/v1/auth/logout");
  });

  it("never retries an interrupted rotation and refuses a different session identity", async () => {
    useLocks();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(tokens())
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValueOnce(tokens())
      .mockResolvedValueOnce(tokens("other-session"));
    vi.stubGlobal("fetch", fetchMock);
    const first = await login("admin@example.com", "password");
    await expect(refresh(first)).rejects.toThrow("connection lost");
    await expect(refresh(first)).rejects.toThrow();
    await expect(restore()).rejects.toThrow("could not be confirmed");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = await login("admin@example.com", "password");
    await expect(refresh(second)).rejects.toThrow("session changed");
    await expect(restore()).rejects.toThrow("could not be confirmed");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("does not use a previous tab's token to clear a newer login cookie", async () => {
    useLocks();
    const fetchMock = vi.fn().mockResolvedValueOnce(tokens()).mockResolvedValueOnce(tokens("session-2"));
    vi.stubGlobal("fetch", fetchMock);
    const first = await login("admin@example.com", "password");
    await login("admin@example.com", "password");
    await expect(logout(first.accessToken, first.generation)).rejects.toThrow("changed in another tab");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not repeat a rotation left pending by an interrupted tab", async () => {
    useLocks();
    const fetchMock = vi.fn().mockResolvedValueOnce(tokens());
    vi.stubGlobal("fetch", fetchMock);
    await login("admin@example.com", "password");
    const key = "ble-smart-access-dashboard-auth-state";
    const state = JSON.parse(localStorage.getItem(key)!);
    localStorage.setItem(key, JSON.stringify({ ...state, pending: "refresh" }));
    await expect(restore()).rejects.toThrow("could not be confirmed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
