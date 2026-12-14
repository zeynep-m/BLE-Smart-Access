import { uuidPattern } from "./permissions";

export type DoorStatus = "active" | "disabled" | "maintenance";
export type OfflineMode = "enabled" | "disabled";
export type FailMode = "fail_secure" | "fail_safe";
export type Door = {
  id: string;
  name: string;
  location: string | null;
  deviceId: string | null;
  status: DoorStatus;
  offlineMode: OfflineMode;
  rssiThreshold: number;
  failMode: FailMode;
};
export type DoorUpdate = { name?: string; location?: string; offlineMode?: OfflineMode; rssiThreshold?: number };

// Same range as the backend and the contract (`Door.rssiThreshold`, dBm).
export const RSSI_MIN = -100;
export const RSSI_MAX = 0;

export class DoorApiError extends Error {
  constructor(message: string, readonly status?: number, readonly outcomeUnknown = false) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDoor(value: unknown): Door {
  if (!isRecord(value) || typeof value.id !== "string" || !uuidPattern.test(value.id) ||
      typeof value.name !== "string" ||
      !(value.location === null || typeof value.location === "string") ||
      !(value.deviceId === null || typeof value.deviceId === "string") ||
      (value.status !== "active" && value.status !== "disabled" && value.status !== "maintenance") ||
      (value.offlineMode !== "enabled" && value.offlineMode !== "disabled") ||
      !Number.isInteger(value.rssiThreshold) || (value.rssiThreshold as number) < RSSI_MIN || (value.rssiThreshold as number) > RSSI_MAX ||
      (value.failMode !== "fail_secure" && value.failMode !== "fail_safe")) {
    throw new DoorApiError("The server returned an invalid door.");
  }
  return {
    id: value.id, name: value.name, location: value.location, deviceId: value.deviceId, status: value.status,
    offlineMode: value.offlineMode, rssiThreshold: value.rssiThreshold as number, failMode: value.failMode,
  };
}

async function request(token: string, path: string, method: "GET" | "PATCH" | "DELETE", body?: DoorUpdate, signal?: AbortSignal): Promise<Response> {
  const write = method !== "GET";
  let response: Response;
  try {
    response = await fetch(path, {
      method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      credentials: "same-origin", ...(body ? { body: JSON.stringify(body) } : {}), signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new DoorApiError(write
      ? "Could not confirm the change. It may have succeeded; close and refresh before retrying."
      : "Cannot reach the server. Check your connection and retry.", undefined, write);
  }
  if (!response.ok) {
    if (response.status === 401) throw new DoorApiError("Your session is no longer valid. Sign in again.", 401);
    if (response.status === 403) throw new DoorApiError("You no longer have permission to manage doors.", 403);
    if (response.status === 400) throw new DoorApiError("The server rejected the submitted values. Check the fields and try again.", 400);
    if (response.status === 404) throw new DoorApiError("The door no longer exists. Refresh the list.", 404);
    if (response.status === 409) throw new DoorApiError("The change conflicts with the current door state. Refresh and check before retrying.", 409);
    throw new DoorApiError(write
      ? "Could not confirm the change. It may have succeeded; close and refresh before retrying."
      : "Could not load doors. Please retry.", response.status, write);
  }
  return response;
}

async function json(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new DoorApiError("The server returned an invalid response.");
  }
}

export async function listDoors(token: string, query: { search: string; status: "" | DoorStatus; cursor: string | null }, signal?: AbortSignal) {
  const params = new URLSearchParams({ limit: "50" });
  if (query.search) params.set("q", query.search);
  if (query.status) params.set("status", query.status);
  if (query.cursor) params.set("cursor", query.cursor);
  const data = await json(await request(token, `/api/v1/doors?${params}`, "GET", undefined, signal));
  if (!isRecord(data) || !Array.isArray(data.data) || !isRecord(data.page) ||
      !(data.page.nextCursor === null || (typeof data.page.nextCursor === "string" && data.page.nextCursor.length > 0))) {
    throw new DoorApiError("The server returned an invalid door list.");
  }
  return { doors: data.data.map(parseDoor), nextCursor: data.page.nextCursor };
}

export async function updateDoor(token: string, id: string, input: DoorUpdate): Promise<void> {
  const response = await request(token, `/api/v1/doors/${encodeURIComponent(id)}`, "PATCH", input);
  try {
    if (response.status !== 200) throw new DoorApiError("Unexpected response.");
    parseDoor(await json(response));
  } catch (error) {
    if (!(error instanceof DoorApiError)) throw error;
    throw new DoorApiError("Could not confirm the change. It may have succeeded; close and refresh before retrying.", undefined, true);
  }
}

export async function deactivateDoor(token: string, id: string): Promise<void> {
  const response = await request(token, `/api/v1/doors/${encodeURIComponent(id)}`, "DELETE");
  if (response.status !== 204) throw new DoorApiError("Could not confirm the change. Close and refresh before retrying.", undefined, true);
}
