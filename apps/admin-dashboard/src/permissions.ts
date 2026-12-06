export type Schedule = {
  days: string[];
  startTime: string;
  endTime: string;
  timezone: string;
};

export type Permission = {
  id: string;
  userId: string;
  doorId: string;
  validFrom: string | null;
  validUntil: string | null;
  schedule: Schedule | null;
};

export type Door = { id: string; name: string; status: "active" | "disabled" | "maintenance" };
export type PermissionCreate = { userId: string; doorId: string; validFrom: string; validUntil: string };
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function localDateTime(value: string): Date | null {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  return local === value ? date : null;
}

export class PermissionApiError extends Error {
  constructor(message: string, readonly status?: number, readonly outcomeUnknown = false) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)));
}

function isSchedule(value: unknown): value is Schedule {
  return isRecord(value) && Array.isArray(value.days) &&
    value.days.every((day: unknown) => typeof day === "string") &&
    typeof value.startTime === "string" && typeof value.endTime === "string" &&
    typeof value.timezone === "string";
}

function parsePermission(value: unknown): Permission {
  if (!isRecord(value) || typeof value.id !== "string" || !uuidPattern.test(value.id) ||
      typeof value.userId !== "string" || !uuidPattern.test(value.userId) ||
      typeof value.doorId !== "string" || !uuidPattern.test(value.doorId) ||
      !isTimestamp(value.validFrom) || !isTimestamp(value.validUntil)) {
    throw new PermissionApiError("The server returned an invalid permission.");
  }
  const schedule = value.schedule;
  if (schedule !== null && !isSchedule(schedule)) {
    throw new PermissionApiError("The server returned an invalid permission schedule.");
  }
  return {
    id: value.id, userId: value.userId, doorId: value.doorId,
    validFrom: value.validFrom, validUntil: value.validUntil,
    schedule,
  };
}

async function request(token: string, path: string, method: "GET" | "POST" | "DELETE", body?: PermissionCreate, signal?: AbortSignal): Promise<Response> {
  const write = method !== "GET";
  let response: Response;
  try {
    response = await fetch(path, {
      method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      credentials: "same-origin", ...(body ? { body: JSON.stringify(body) } : {}), signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new PermissionApiError(write
      ? "Could not confirm the change. It may have succeeded; close and refresh before retrying."
      : "Cannot reach the server. Check your connection and retry.", undefined, write);
  }
  if (!response.ok) {
    if (response.status === 401) throw new PermissionApiError("Your session is no longer valid. Sign in again.", 401);
    if (response.status === 403) throw new PermissionApiError("You no longer have permission to manage access.", 403);
    if (response.status === 409) throw new PermissionApiError("The permission conflicts with existing data, or the user or door is disabled. Refresh and check before retrying.", 409);
    if (response.status === 400) throw new PermissionApiError("The server rejected the submitted values. Check the fields and try again.", 400);
    if (response.status === 404) throw new PermissionApiError("The user, door, or permission no longer exists. Refresh and try again.", 404);
    throw new PermissionApiError(write
      ? "Could not confirm the change. It may have succeeded; close and refresh before retrying."
      : "Could not load permissions. Please retry.", response.status, write);
  }
  return response;
}

async function json(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new PermissionApiError("The server returned an invalid response.");
  }
}

function parsePage(value: unknown): { data: unknown[]; nextCursor: string | null } {
  if (!isRecord(value) || !Array.isArray(value.data) || !isRecord(value.page) ||
      !(value.page.nextCursor === null || (typeof value.page.nextCursor === "string" && value.page.nextCursor.length > 0))) {
    throw new PermissionApiError("The server returned an invalid list.");
  }
  return { data: value.data, nextCursor: value.page.nextCursor };
}

export async function listPermissions(token: string, query: { userId: string; doorId: string; cursor: string | null }, signal?: AbortSignal) {
  const params = new URLSearchParams({ limit: "50" });
  if (query.userId) params.set("userId", query.userId);
  if (query.doorId) params.set("doorId", query.doorId);
  if (query.cursor) params.set("cursor", query.cursor);
  const page = parsePage(await json(await request(token, `/api/v1/permissions?${params}`, "GET", undefined, signal)));
  return { permissions: page.data.map(parsePermission), nextCursor: page.nextCursor };
}

export async function listDoors(token: string, cursor: string | null, signal?: AbortSignal) {
  const params = new URLSearchParams({ limit: "50" });
  if (cursor) params.set("cursor", cursor);
  const page = parsePage(await json(await request(token, `/api/v1/doors?${params}`, "GET", undefined, signal)));
  const doors = page.data.map((value): Door => {
    if (!isRecord(value) || typeof value.id !== "string" || !uuidPattern.test(value.id) ||
        typeof value.name !== "string" || (value.status !== "active" && value.status !== "disabled" && value.status !== "maintenance")) {
      throw new PermissionApiError("The server returned an invalid door.");
    }
    return { id: value.id, name: value.name, status: value.status };
  });
  return { doors, nextCursor: page.nextCursor };
}

export async function createPermission(token: string, input: PermissionCreate): Promise<void> {
  const response = await request(token, "/api/v1/permissions", "POST", input);
  try {
    if (response.status !== 201) throw new PermissionApiError("Unexpected response.");
    parsePermission(await json(response));
  } catch {
    throw new PermissionApiError("Could not confirm the change. It may have succeeded; close and refresh before retrying.", undefined, true);
  }
}

export async function revokePermission(token: string, id: string): Promise<void> {
  const response = await request(token, `/api/v1/permissions/${encodeURIComponent(id)}`, "DELETE");
  if (response.status !== 204) throw new PermissionApiError("Could not confirm the change. It may have succeeded; close and refresh before retrying.", undefined, true);
}
