export type AccessRecord = {
  id: string;
  doorId: string | null;
  doorName: string | null;
  occurredAt: string | null;
  receivedAt: string;
  timeSource?: string | null;
  decision: "GRANTED" | "DENIED";
  reasonCode: string;
  source: "issuance" | "device";
};

export type AccessPage = {
  data: AccessRecord[];
  nextCursor: string | null;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isAccessRecord(value: unknown): value is AccessRecord {
  return isObject(value) &&
    typeof value.id === "string" && value.id.length > 0 &&
    isNullableString(value.doorId) && isNullableString(value.doorName) &&
    (value.occurredAt === null || isTimestamp(value.occurredAt)) &&
    isTimestamp(value.receivedAt) &&
    (value.timeSource === undefined || isNullableString(value.timeSource)) &&
    (value.decision === "GRANTED" || value.decision === "DENIED") &&
    typeof value.reasonCode === "string" &&
    (value.source === "issuance" || value.source === "device");
}

export function parseAccessPage(value: unknown): AccessPage {
  if (
    !isObject(value) || !Array.isArray(value.data) || !value.data.every(isAccessRecord) ||
    !isObject(value.page) ||
    !(value.page.nextCursor === null ||
      (typeof value.page.nextCursor === "string" && value.page.nextCursor.length > 0))
  ) {
    throw new Error("Access history returned an invalid response.");
  }
  return { data: value.data, nextCursor: value.page.nextCursor };
}

export async function fetchAccessPage(
  get: (path: string, signal?: AbortSignal) => Promise<Response>,
  cursor: string | null,
  signal: AbortSignal,
): Promise<AccessPage> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  const response = await get(`/me/access-logs${query}`, signal);
  if (!response.ok) {
    throw new Error(response.status === 401
      ? "Your session could not be verified. Please sign out and sign in again."
      : `Unable to load access history (HTTP ${response.status}). Please try again.`);
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error("Access history returned an invalid response.");
  }
  return parseAccessPage(value);
}

export function recordTime(record: AccessRecord): string {
  if (record.source === "device" &&
      (record.timeSource !== "device_uptime" || !record.occurredAt)) {
    return `Access time unknown · Received ${new Date(record.receivedAt).toLocaleString()}`;
  }
  if (!record.occurredAt) return "Time unknown";
  const label = record.source === "issuance" ? "Decision time" : "Estimated access time";
  return `${label}: ${new Date(record.occurredAt).toLocaleString()}`;
}
