import { uuidPattern } from "./permissions";

export type DoorStatus = "active" | "disabled" | "maintenance";
export type OfflineMode = "enabled" | "disabled";
export type FailMode = "fail_secure" | "fail_safe";
export type Door = {
  id: string;
  name: string;
  location: string | null;
  deviceId: string | null;
  // False once DELETE has revoked the device; a door disabled with PATCH keeps an active device.
  deviceActive: boolean;
  status: DoorStatus;
  offlineMode: OfflineMode;
  rssiThreshold: number;
  failMode: FailMode;
};
export type DoorUpdate = { name?: string; location?: string; offlineMode?: OfflineMode; rssiThreshold?: number };
type DoorActivation = { status: "active"; deviceId: string };
// Fail mode is left to the backend default (fail-secure) until the advisor decides it (AD-T2).
export type DoorCreate = { name: string; location?: string; deviceId: string; offlineMode: OfflineMode; rssiThreshold: number };
// The values the installer needs to provision the board (provision/door.csv). The door key is returned once.
export type DoorRegistration = { door: Door; bleId: number; doorKey: string };

const DOOR_KEY_PATTERN = /^[0-9a-f]{64}$/i;

// Same format as the backend's device ID check.
export const DEVICE_ID_PATTERN = /^ACD-[0-9]{4}$/;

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
      !(value.deviceId === null || typeof value.deviceId === "string") || typeof value.deviceActive !== "boolean" ||
      (value.status !== "active" && value.status !== "disabled" && value.status !== "maintenance") ||
      (value.offlineMode !== "enabled" && value.offlineMode !== "disabled") ||
      !Number.isInteger(value.rssiThreshold) || (value.rssiThreshold as number) < RSSI_MIN || (value.rssiThreshold as number) > RSSI_MAX ||
      (value.failMode !== "fail_secure" && value.failMode !== "fail_safe")) {
    throw new DoorApiError("The server returned an invalid door.");
  }
  return {
    id: value.id, name: value.name, location: value.location, deviceId: value.deviceId, deviceActive: value.deviceActive, status: value.status,
    offlineMode: value.offlineMode, rssiThreshold: value.rssiThreshold as number, failMode: value.failMode,
  };
}

async function request(token: string, path: string, method: "GET" | "POST" | "PATCH" | "DELETE", body?: DoorUpdate | DoorActivation | DoorCreate, signal?: AbortSignal): Promise<Response> {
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

// Registers a door and its device. The response holds the door key exactly once; if it cannot be read,
// the door may exist without the installer having its key, so the outcome is reported as uncertain.
export async function createDoor(token: string, input: DoorCreate): Promise<DoorRegistration> {
  let response: Response;
  try {
    response = await request(token, "/api/v1/doors", "POST", input);
  } catch (error) {
    if (error instanceof DoorApiError && error.status === 409) {
      throw new DoorApiError("This device ID is already registered. Enter the ID of a newly provisioned device.", 409);
    }
    if (error instanceof DoorApiError && error.status === 400) {
      throw new DoorApiError("The server rejected the submitted values. Check the fields and try again.", 400);
    }
    if (error instanceof DoorApiError && error.status === 503) {
      throw new DoorApiError("The security service is unavailable, so the door was not registered. Try again later.", 503);
    }
    throw error;
  }
  try {
    if (response.status !== 201) throw new DoorApiError("Unexpected response.");
    const data = await json(response);
    if (!isRecord(data) || !Number.isInteger(data.bleId) || (data.bleId as number) < 1 || (data.bleId as number) > 0xffffffff ||
        typeof data.doorKey !== "string" || !DOOR_KEY_PATTERN.test(data.doorKey)) {
      throw new DoorApiError("Invalid registration.");
    }
    return { door: parseDoor(data), bleId: data.bleId as number, doorKey: data.doorKey.toLowerCase() };
  } catch (error) {
    if (!(error instanceof DoorApiError)) throw error;
    throw new DoorApiError("The door may have been registered, but its key could not be read. Refresh the list; a door whose key was lost must be deactivated and registered again as a new door with a new device.", undefined, true);
  }
}

export async function updateDoor(token: string, id: string, input: DoorUpdate): Promise<void> {
  await patchDoor(token, id, input);
}

// Reactivates a door whose device was revoked. A revoked device cannot be registered again, so this
// registers a new, provisioned device (PATCH with status and deviceId).
export async function activateDoor(token: string, id: string, deviceId: string): Promise<void> {
  try {
    await patchDoor(token, id, { status: "active", deviceId });
  } catch (error) {
    if (error instanceof DoorApiError && error.status === 409) {
      throw new DoorApiError("This device ID is already registered. A revoked device cannot be reused; enter the ID of a newly provisioned device.", 409);
    }
    if (error instanceof DoorApiError && error.status === 400) {
      throw new DoorApiError("The server rejected the device ID. It must look like ACD-0001.", 400);
    }
    throw error;
  }
}

async function patchDoor(token: string, id: string, input: DoorUpdate | DoorActivation): Promise<void> {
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
