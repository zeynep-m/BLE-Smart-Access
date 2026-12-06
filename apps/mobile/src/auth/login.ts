import { saveAuthTokens } from "./token-storage";

export type AuthenticatedUser = {
  id: string;
  email: string;
  fullName: string;
  role: "admin" | "user";
};

export type AuthSessionResponse = {
  accessToken: string;
  refreshToken: string;
  tokenType: "Bearer";
  expiresIn: number;
  user: AuthenticatedUser;
};

export class LoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoginError";
  }
}

export class AuthApiError extends LoginError {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "AuthApiError";
  }
}

export function getApiBaseUrl(): string {
  const configuredUrl = process.env.EXPO_PUBLIC_API_BASE_URL?.trim();
  if (!configuredUrl) {
    throw new LoginError("Sign-in service is not configured. Set EXPO_PUBLIC_API_BASE_URL.");
  }

  let url: URL;
  try {
    url = new URL(configuredUrl);
  } catch {
    throw new LoginError("Sign-in service URL is invalid.");
  }

  const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new LoginError("Sign-in service must use HTTPS, except for localhost development.");
  }

  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAuthSession(value: unknown): AuthSessionResponse | null {
  if (!isRecord(value) || !isRecord(value.user)) {
    return null;
  }

  const { accessToken, refreshToken, tokenType, expiresIn, user } = value;
  if (
    typeof accessToken !== "string" ||
    !accessToken.trim() ||
    typeof refreshToken !== "string" ||
    !refreshToken.trim() ||
    tokenType !== "Bearer" ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0 ||
    typeof user.id !== "string" ||
    typeof user.email !== "string" ||
    typeof user.fullName !== "string" ||
    (user.role !== "admin" && user.role !== "user")
  ) {
    return null;
  }

  return {
    accessToken,
    refreshToken,
    tokenType,
    expiresIn,
    user: {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
    },
  };
}

function responseErrorMessage(code: string | null, status: number): string {
  if (code === "INVALID_CREDENTIALS") {
    return "Email or password is incorrect.";
  }
  if (code === "RATE_LIMITED" || status === 429) {
    return "Too many sign-in attempts. Try again later.";
  }
  if (status === 403) {
    return "This account cannot sign in to the mobile app.";
  }
  if (status === 401) {
    return "Your session has expired. Please sign in again.";
  }
  return "Unable to complete authentication. Please try again.";
}

async function responseError(response: Response): Promise<AuthApiError> {
  let responseBody: unknown;
  try {
    responseBody = await response.json();
  } catch {
    responseBody = null;
  }

  const error = isRecord(responseBody) && isRecord(responseBody.error) ? responseBody.error : null;
  const code = typeof error?.code === "string" ? error.code : null;
  return new AuthApiError(
    responseErrorMessage(code, response.status),
    response.status,
    code,
  );
}

async function postAuth(path: string, body: Record<string, string>, accessToken?: string): Promise<Response> {
  const apiBaseUrl = getApiBaseUrl();
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw new LoginError("Unable to reach the sign-in service. Check your connection and API URL.");
  }
  return response;
}

async function requestAuthSession(path: string, body: Record<string, string>): Promise<AuthSessionResponse> {
  const response = await postAuth(path, body);
  if (!response.ok) {
    throw await responseError(response);
  }

  let responseBody: unknown;
  try {
    responseBody = await response.json();
  } catch {
    throw new LoginError("Sign-in service returned an invalid response.");
  }

  const result = parseAuthSession(responseBody);
  if (!result) {
    throw new LoginError("Sign-in service returned an invalid response.");
  }

  return result;
}

export async function login(email: string, password: string): Promise<AuthenticatedUser> {
  const result = await requestAuthSession("/auth/login", {
    email,
    password,
    client: "mobile",
  });

  try {
    await saveAuthTokens({
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
    });
  } catch {
    throw new LoginError("Unable to securely save your session. Please try again.");
  }

  return result.user;
}

export async function refreshAuthSession(refreshToken: string): Promise<AuthSessionResponse> {
  return requestAuthSession("/auth/refresh", { refreshToken });
}

export async function logout(accessToken: string): Promise<void> {
  const response = await postAuth("/auth/logout", {}, accessToken);
  if (response.status !== 204) {
    throw await responseError(response);
  }
}
