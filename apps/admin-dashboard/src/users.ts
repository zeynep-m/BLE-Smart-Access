export type User = {
  id: string;
  fullName: string;
  email: string;
  role: "admin" | "user";
  status: "active" | "disabled";
};

export type UserInput = {
  fullName: string;
  role: User["role"];
};

export type UserCreate = UserInput & {
  email: string;
  initialPassword: string;
};

export type UserUpdate = Partial<Pick<User, "fullName" | "role" | "status">>;

export function changedUserFields(user: User, values: Pick<User, "fullName" | "role" | "status">): UserUpdate {
  const changes: UserUpdate = {};
  const fullName = values.fullName.trim();
  if (fullName !== user.fullName) changes.fullName = fullName;
  if (values.role !== user.role) changes.role = values.role;
  if (values.status !== user.status) changes.status = values.status;
  return changes;
}

export class UserApiError extends Error {
  constructor(message: string, readonly status?: number, readonly outcomeUnknown = false) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseUser(value: unknown): User {
  if (
    !isRecord(value) || typeof value.id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.id) ||
    typeof value.fullName !== "string" || typeof value.email !== "string" ||
    (value.role !== "admin" && value.role !== "user") ||
    (value.status !== "active" && value.status !== "disabled")
  ) {
    throw new UserApiError("The server returned an invalid user response. Refresh the list before retrying.");
  }
  return { id: value.id, fullName: value.fullName, email: value.email, role: value.role, status: value.status };
}

async function request(
  token: string,
  path: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  body?: UserCreate | UserUpdate,
  signal?: AbortSignal,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      credentials: "same-origin",
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new UserApiError(method === "GET"
      ? "Cannot reach the server. Check your connection and retry."
      : "Could not confirm the change. It may have succeeded; refresh the list before retrying.", undefined, method !== "GET");
  }
  if (!response.ok) {
    if (response.status === 401) throw new UserApiError("Your session is no longer valid. Sign in again.", 401);
    if (response.status === 403) throw new UserApiError("You no longer have permission to manage users.", 403);
    if (response.status === 409) {
      let data: unknown;
      try {
        data = await response.json();
      } catch {
        throw new UserApiError("The change conflicts with existing data. Refresh and try again.", 409);
      }
      const message = isRecord(data) && isRecord(data.error) && typeof data.error.message === "string"
        ? data.error.message
        : "The change conflicts with existing data. Refresh and try again.";
      throw new UserApiError(message, 409);
    }
    if (response.status === 400) throw new UserApiError("The server rejected the submitted values. Check the fields and try again.", 400);
    if (response.status === 404) throw new UserApiError("The user no longer exists. Refresh the list.", 404);
    throw new UserApiError(method === "GET"
      ? "Could not load users. Please retry."
      : "Could not confirm the change. It may have succeeded; refresh the list before retrying.", response.status, method !== "GET");
  }
  return response;
}

async function json(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new UserApiError("The server returned an invalid response. Refresh the list before retrying.");
  }
}

export async function listUsers(
  token: string,
  query: { search: string; status: "" | User["status"]; cursor: string | null },
  signal?: AbortSignal,
): Promise<{ users: User[]; nextCursor: string | null }> {
  const params = new URLSearchParams({ limit: "50" });
  if (query.search) params.set("q", query.search);
  if (query.status) params.set("status", query.status);
  if (query.cursor) params.set("cursor", query.cursor);
  const response = await request(token, `/api/v1/users?${params}`, "GET", undefined, signal);
  const data = await json(response);
  if (!isRecord(data) || !Array.isArray(data.data) || !isRecord(data.page) ||
      (data.page.nextCursor !== null && (typeof data.page.nextCursor !== "string" || !data.page.nextCursor))) {
    throw new UserApiError("The server returned an invalid user list.");
  }
  return { users: data.data.map(parseUser), nextCursor: data.page.nextCursor };
}

export async function createUser(token: string, input: UserCreate): Promise<User> {
  const response = await request(token, "/api/v1/users", "POST", input);
  try {
    return parseUser(await json(response));
  } catch (error) {
    if (!(error instanceof UserApiError)) throw error;
    throw new UserApiError("Could not confirm the change. It may have succeeded; refresh the list before retrying.", undefined, true);
  }
}

export async function updateUser(token: string, id: string, input: UserUpdate): Promise<User> {
  const response = await request(token, `/api/v1/users/${encodeURIComponent(id)}`, "PATCH", input);
  try {
    return parseUser(await json(response));
  } catch (error) {
    if (!(error instanceof UserApiError)) throw error;
    throw new UserApiError("Could not confirm the change. It may have succeeded; refresh the list before retrying.", undefined, true);
  }
}

export async function deactivateUser(token: string, id: string): Promise<void> {
  const response = await request(token, `/api/v1/users/${encodeURIComponent(id)}`, "DELETE");
  if (response.status !== 204) throw new UserApiError("Could not confirm the change. Refresh the list before retrying.", undefined, true);
}
