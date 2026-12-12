export type DashboardSession = {
  accessToken: string;
  expiresAt: number;
  user: { email: string; fullName: string };
  generation?: string;
};

const LOCK_NAME = "ble-smart-access-dashboard-auth";
const STATE_KEY = "ble-smart-access-dashboard-auth-state";
const AUTH_TIMEOUT_MS = 15_000;

type AuthState = {
  generation: string | null;
  identity: string | null;
  pending: "login" | "refresh" | "logout" | null;
};

class InvalidAuthStateError extends Error {}

function readAuthState(): AuthState | null {
  const raw = localStorage.getItem(STATE_KEY);
  if (raw === null) return null;
  let state: unknown;
  try {
    state = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new InvalidAuthStateError("Dashboard session coordination is unavailable. Sign in again.");
  }
  if (!isRecord(state) || (state.generation !== null && typeof state.generation !== "string") ||
      (state.identity !== null && typeof state.identity !== "string") ||
      (state.pending !== null && state.pending !== "login" && state.pending !== "refresh" && state.pending !== "logout")) {
    throw new InvalidAuthStateError("Dashboard session coordination is unavailable. Sign in again.");
  }
  return { generation: state.generation, identity: state.identity, pending: state.pending };
}

function writeAuthState(state: AuthState): void {
  localStorage.setItem(STATE_KEY, JSON.stringify(state));
}

function coordinated(): boolean {
  return typeof navigator.locks?.request === "function";
}

async function withAuthLock<T>(operation: () => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("Another tab is still completing a session operation. Please try again."));
  }, AUTH_TIMEOUT_MS);
  try {
    return await navigator.locks.request(LOCK_NAME, { signal: controller.signal }, () => {
      clearTimeout(timer);
      return operation();
    });
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

class LoginRejectedError extends Error {}

async function withAuthTimeout<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);
  try {
    return await request(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function parseSession(data: unknown, startedAt: number, action: "sign-in" | "refresh"): DashboardSession {
  if (
    !isRecord(data) || typeof data.accessToken !== "string" || !data.accessToken ||
    typeof data.expiresIn !== "number" || !Number.isInteger(data.expiresIn) ||
    data.expiresIn <= 0 || data.expiresIn > 2_147_483 ||
    !isRecord(data.user) || data.user.role !== "admin" || data.user.status !== "active" ||
    typeof data.user.email !== "string" || !data.user.email ||
    typeof data.user.fullName !== "string"
  ) {
    throw new Error(`The server returned an invalid ${action} response.`);
  }
  const expiresAt = startedAt + data.expiresIn * 1000;
  if (expiresAt <= Date.now()) {
    throw new Error(`The ${action} session expired. Please sign in again.`);
  }
  return {
    accessToken: data.accessToken,
    expiresAt,
    user: { email: data.user.email, fullName: data.user.fullName },
  };
}

async function loginRequest(email: string, password: string): Promise<DashboardSession> {
  return withAuthTimeout(async (signal) => {
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await fetch("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email, password, client: "dashboard" }),
        signal,
      });
    } catch {
      throw new Error("Cannot reach the server. Sign-in could not be confirmed; please try again.");
    }

    if (!response.ok) {
      if (response.status === 401) throw new LoginRejectedError("Incorrect email or password.");
      if (response.status === 403) throw new LoginRejectedError("Only administrators can sign in to the dashboard.");
      if (response.status === 429) throw new LoginRejectedError("Too many sign-in attempts. Try again later.");
      if (response.status === 400) throw new LoginRejectedError("Check your email and password and try again.");
      throw new Error("Sign-in failed. Please try again.");
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new Error("The server returned an invalid sign-in response.");
    }
    return parseSession(data, startedAt, "sign-in");
  });
}

export async function login(email: string, password: string): Promise<DashboardSession> {
  if (!coordinated()) return loginRequest(email, password);
  return withAuthLock(async () => {
    let previous: AuthState | null;
    try {
      previous = readAuthState();
    } catch (error) {
      if (!(error instanceof InvalidAuthStateError)) throw error;
      console.warn("Discarding invalid dashboard session coordination state during sign-in.");
      previous = null;
    }
    // A rejected sign-in leaves the cookie unchanged, so an unconfirmed logout stays retryable.
    const retained = previous && (!previous.pending || previous.pending === "logout") ? previous : null;
    writeAuthState({ generation: retained?.generation ?? null, identity: retained?.identity ?? null, pending: "login" });
    try {
      const session = await loginRequest(email, password);
      const generation = crypto.randomUUID();
      writeAuthState({ generation, identity: tokenIdentity(session.accessToken), pending: null });
      return { ...session, generation };
    } catch (error) {
      if (error instanceof LoginRejectedError) {
        writeAuthState(retained ?? { generation: null, identity: null, pending: previous?.pending ?? null });
      } else {
        writeAuthState({ generation: null, identity: null, pending: "login" });
      }
      throw error;
    }
  });
}

function tokenIdentity(token: string): string {
  const payload = token.split(".")[1];
  if (!payload) throw new Error("Invalid session token.");
  const claims: unknown = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
  if (!isRecord(claims) || typeof claims.sid !== "string" || typeof claims.sub !== "string") {
    throw new Error("Invalid session token.");
  }
  return JSON.stringify([claims.sid, claims.sub]);
}

async function rotate(state: AuthState): Promise<DashboardSession> {
  if (!state.generation || !state.identity || state.pending) {
    throw new Error("Session refresh cannot be safely resumed. Sign in again.");
  }
  writeAuthState({ ...state, pending: "refresh" });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);
  try {
    const startedAt = Date.now();
    const response = await fetch("/api/v1/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: "{}",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("Session refresh failed. Sign in again.");
    const next = parseSession(await response.json(), startedAt, "refresh");
    if (tokenIdentity(next.accessToken) !== state.identity) {
      throw new Error("Dashboard session changed. Sign in again.");
    }
    writeAuthState({ ...state, pending: null });
    return { ...next, generation: state.generation };
  } catch (error) {
    writeAuthState({ generation: null, identity: null, pending: "refresh" });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function refresh(session: DashboardSession): Promise<DashboardSession> {
  if (!session.generation || !coordinated()) throw new Error("Session refresh is unavailable.");
  return withAuthLock(async () => {
    const state = readAuthState();
    if (!state || state.generation !== session.generation || state.identity !== tokenIdentity(session.accessToken)) {
      throw new Error("Dashboard session changed. Sign in again.");
    }
    return rotate(state);
  });
}

let restoring: Promise<DashboardSession | null> | null = null;
export function restore(): Promise<DashboardSession | null> {
  if (!coordinated()) return Promise.resolve(null);
  if (restoring) return restoring;
  const request = withAuthLock(async () => {
    const state = readAuthState();
    if (state?.pending && state.pending !== "login") {
      throw new Error("The previous session operation could not be confirmed. Sign in again.");
    }
    if (!state?.generation || !state.identity || state.pending) return null;
    return rotate(state);
  }).finally(() => { restoring = null; });
  restoring = request;
  return request;
}

export function isCurrentSession(session: DashboardSession): boolean {
  if (!session.generation) return true;
  try {
    const state = readAuthState();
    return state?.generation === session.generation;
  } catch {
    return false;
  }
}

export function hasPendingLogout(session: DashboardSession): boolean {
  if (!session.generation) return false;
  try {
    const state = readAuthState();
    return state?.generation === session.generation && state.pending === "logout";
  } catch (error) {
    console.warn("Could not read dashboard logout state.", error);
    return false;
  }
}

export function listenForSessionChanges(callback: () => void): () => void {
  const listener = (event: StorageEvent) => {
    if (event.key === STATE_KEY || event.key === null) callback();
  };
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}

async function logoutRequest(accessToken: string): Promise<void> {
  return withAuthTimeout(async (signal) => {
    let response: Response;
    try {
      response = await fetch("/api/v1/auth/logout", {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "same-origin",
        signal,
      });
    } catch {
      throw new Error("Cannot reach the server. Log out could not be confirmed; please retry.");
    }
    if (response.status !== 204) {
      throw new Error("Log out could not be confirmed by the server. Please retry.");
    }
  });
}

export async function logout(accessToken: string, generation?: string): Promise<void> {
  if (!generation || !coordinated()) return logoutRequest(accessToken);
  return withAuthLock(async () => {
    const state = readAuthState();
    if (!state || state.generation !== generation || (state.pending && state.pending !== "logout")) {
      throw new Error("The dashboard session changed in another tab. Sign in again.");
    }
    writeAuthState({ ...state, pending: "logout" });
    await logoutRequest(accessToken);
    writeAuthState({ generation: null, identity: null, pending: null });
  });
}
