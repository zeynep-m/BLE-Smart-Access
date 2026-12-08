export type DashboardSummary = {
  activeUsers: number;
  activeDoors: number;
  activePermissions: number;
  records: number;
  granted: number;
  denied: number;
};

export class DashboardError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function getDashboardSummary(token: string, signal?: AbortSignal, now = new Date()): Promise<DashboardSummary> {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const params = new URLSearchParams({ from: start.toISOString(), to: end.toISOString() });
  let response: Response;
  try {
    response = await fetch(`/api/v1/dashboard/summary?${params}`, {
      headers: { Authorization: `Bearer ${token}` },
      credentials: "same-origin",
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new DashboardError("Cannot reach the server. Please retry.");
  }
  if (!response.ok) {
    if (response.status === 401) throw new DashboardError("Your session is no longer valid. Sign in again.", 401);
    if (response.status === 403) throw new DashboardError("You no longer have permission to view the dashboard.", 403);
    throw new DashboardError("Could not load the dashboard summary. Please retry.", response.status);
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new DashboardError("The server returned an invalid dashboard summary.");
  }
  if (!isRecord(data)) {
    throw new DashboardError("The server returned an invalid dashboard summary.");
  }
  const { activeUsers, activeDoors, activePermissions, records, granted, denied } = data;
  if (![activeUsers, activeDoors, activePermissions, records, granted, denied].every(
    (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
  ) || typeof activeUsers !== "number" || typeof activeDoors !== "number" ||
      typeof activePermissions !== "number" || typeof records !== "number" ||
      typeof granted !== "number" || typeof denied !== "number" || records !== granted + denied) {
    throw new DashboardError("The server returned an invalid dashboard summary.");
  }
  return { activeUsers, activeDoors, activePermissions, records, granted, denied };
}
