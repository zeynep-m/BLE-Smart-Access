export type DashboardSession = {
  accessToken: string;
  expiresAt: number;
  user: { email: string; fullName: string };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function login(email: string, password: string): Promise<DashboardSession> {
  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetch("/api/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ email, password, client: "dashboard" }),
    });
  } catch {
    throw new Error("Cannot reach the server. Check your connection and try again.");
  }

  if (!response.ok) {
    if (response.status === 401) throw new Error("Incorrect email or password.");
    if (response.status === 403) throw new Error("Only administrators can sign in to the dashboard.");
    if (response.status === 429) throw new Error("Too many sign-in attempts. Try again later.");
    if (response.status === 400) throw new Error("Check your email and password and try again.");
    throw new Error("Sign-in failed. Please try again.");
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new Error("The server returned an invalid sign-in response.");
  }
  if (
    !isRecord(data) || typeof data.accessToken !== "string" || !data.accessToken ||
    typeof data.expiresIn !== "number" || !Number.isInteger(data.expiresIn) ||
    data.expiresIn <= 0 || data.expiresIn > 2_147_483 ||
    !isRecord(data.user) || data.user.role !== "admin" || data.user.status !== "active" ||
    typeof data.user.email !== "string" || !data.user.email ||
    typeof data.user.fullName !== "string"
  ) {
    throw new Error("The server returned an invalid sign-in response.");
  }
  const expiresAt = startedAt + data.expiresIn * 1000;
  if (expiresAt <= Date.now()) {
    throw new Error("The sign-in session expired. Please try again.");
  }
  return {
    accessToken: data.accessToken,
    expiresAt,
    user: { email: data.user.email, fullName: data.user.fullName },
  };
}

export async function logout(accessToken: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch("/api/v1/auth/logout", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      credentials: "same-origin",
    });
  } catch {
    throw new Error("Cannot reach the server. Log out could not be confirmed; please retry.");
  }
  if (response.status !== 204) {
    throw new Error("Log out could not be confirmed by the server. Please retry.");
  }
}
