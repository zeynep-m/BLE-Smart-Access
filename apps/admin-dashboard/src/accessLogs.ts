export type AccessLog = {
  id: string;
  occurredAt: string | null;
  receivedAt: string;
  timeSource?: "device_uptime" | "server_receipt" | "server_clock";
  userId: string | null;
  userName: string | null;
  doorId: string | null;
  doorName: string | null;
  decision: "GRANTED" | "DENIED";
  reasonCode: string;
  source: "device" | "issuance";
  reviewStatus: string;
  riskScore: number | null;
};

export type LogQuery = {
  userId: string;
  doorId: string;
  date: string;
  decision: "" | AccessLog["decision"];
  reviewStatus?: "" | "pending" | "approved" | "flagged";
  cursor: string | null;
};

// Offline review (ADR-0003): offline-approved door events need an admin to approve or flag them.
export type ReviewResult = "approved" | "flagged";
export const REVIEW_NOTE_MAX = 500;

export class AccessLogError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function parseLog(value: unknown): AccessLog {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id ||
      !nullableString(value.occurredAt) || (value.occurredAt !== null && !Number.isFinite(Date.parse(value.occurredAt))) ||
      typeof value.receivedAt !== "string" || !Number.isFinite(Date.parse(value.receivedAt)) ||
      !nullableString(value.userId ?? null) || !nullableString(value.userName ?? null) ||
      !nullableString(value.doorId) || !nullableString(value.doorName ?? null) ||
      (value.decision !== "GRANTED" && value.decision !== "DENIED") ||
      typeof value.reasonCode !== "string" || (value.source !== "device" && value.source !== "issuance") ||
      typeof value.reviewStatus !== "string" ||
      (value.riskScore != null && (typeof value.riskScore !== "number" || !Number.isFinite(value.riskScore) || value.riskScore < 0 || value.riskScore > 1)) ||
      (value.timeSource !== undefined && value.timeSource !== "device_uptime" &&
        value.timeSource !== "server_receipt" && value.timeSource !== "server_clock")) {
    throw new AccessLogError("The server returned an invalid access record.");
  }
  return {
    id: value.id,
    occurredAt: value.occurredAt,
    receivedAt: value.receivedAt,
    userId: typeof value.userId === "string" ? value.userId : null,
    userName: typeof value.userName === "string" ? value.userName : null,
    doorId: value.doorId,
    doorName: typeof value.doorName === "string" ? value.doorName : null,
    decision: value.decision,
    reasonCode: value.reasonCode,
    source: value.source,
    reviewStatus: value.reviewStatus,
    riskScore: typeof value.riskScore === "number" ? value.riskScore : null,
    timeSource: value.timeSource,
  };
}

export async function listAccessLogs(token: string, query: LogQuery, signal?: AbortSignal) {
  const params = new URLSearchParams({ limit: "50" });
  if (query.userId) params.set("userId", query.userId);
  if (query.doorId) params.set("doorId", query.doorId);
  if (query.decision) params.set("decision", query.decision);
  if (query.reviewStatus) params.set("reviewStatus", query.reviewStatus);
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.date) {
    const start = new Date(`${query.date}T00:00:00`);
    if (!Number.isFinite(start.getTime())) throw new AccessLogError("Enter a valid date.");
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    params.set("from", start.toISOString());
    params.set("to", end.toISOString());
  }
  let response: Response;
  try {
    response = await fetch(`/api/v1/access-logs?${params}`, {
      headers: { Authorization: `Bearer ${token}` },
      credentials: "same-origin",
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new AccessLogError("Cannot reach the server. Please retry.");
  }
  if (!response.ok) {
    if (response.status === 401) throw new AccessLogError("Your session is no longer valid. Sign in again.", 401);
    if (response.status === 403) throw new AccessLogError("You no longer have permission to view access records.", 403);
    if (response.status === 400) throw new AccessLogError("Check the user ID, door ID and date filters.", 400);
    throw new AccessLogError("Could not load access records. Please retry.", response.status);
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new AccessLogError("The server returned an invalid access record list.");
  }
  if (!isRecord(data) || !Array.isArray(data.data) || !isRecord(data.page) ||
      (data.page.nextCursor !== null && (typeof data.page.nextCursor !== "string" || !data.page.nextCursor))) {
    throw new AccessLogError("The server returned an invalid access record list.");
  }
  return { logs: data.data.map(parseLog), nextCursor: data.page.nextCursor };
}

export async function reviewAccessLog(token: string, id: string, reviewStatus: ReviewResult, note = ""): Promise<AccessLog> {
  const trimmed = note.trim();
  if (trimmed.length > REVIEW_NOTE_MAX) throw new AccessLogError(`The note can be at most ${REVIEW_NOTE_MAX} characters.`, 400);
  const unknownOutcome = "Could not confirm the review. It may have been saved; refresh before trying again.";
  let response: Response;
  try {
    response = await fetch(`/api/v1/access-logs/${encodeURIComponent(id)}/review`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(trimmed ? { reviewStatus, note: trimmed } : { reviewStatus }),
    });
  } catch {
    throw new AccessLogError(unknownOutcome);
  }
  if (!response.ok) {
    if (response.status === 401) throw new AccessLogError("Your session is no longer valid. Sign in again.", 401);
    if (response.status === 403) throw new AccessLogError("You no longer have permission to review access records.", 403);
    if (response.status === 404) throw new AccessLogError("The access record no longer exists. Refresh the list.", 404);
    if (response.status === 409) throw new AccessLogError("This record does not need a review or was already reviewed. Refresh the list.", 409);
    if (response.status === 400) throw new AccessLogError("The server rejected the review. Check the note and try again.", 400);
    throw new AccessLogError(unknownOutcome, response.status);
  }
  try {
    return parseLog(await response.json());
  } catch {
    throw new AccessLogError(unknownOutcome);
  }
}

type MonitorCallbacks = {
  onConnection: (state: "connecting" | "live" | "reconnecting") => void;
  onLoading: (loading: boolean) => void;
  onPage: (page: Awaited<ReturnType<typeof listAccessLogs>>) => void;
  onError: (message: string) => void;
  onUnauthorized: () => void;
};

async function readStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onEvent: (event: string) => boolean,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let line = "";
  let event = "";
  let hasData = false;
  let afterCarriageReturn = false;
  const processLine = () => {
    if (!line) {
      const keepReading = !hasData || onEvent(event || "message");
      event = "";
      hasData = false;
      return keepReading;
    }
    if (!line.startsWith(":")) {
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") event = value;
      else if (field === "data") hasData = true;
    }
    return true;
  };

  try {
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done) return;
      for (const char of decoder.decode(chunk.value, { stream: true })) {
        if (afterCarriageReturn) {
          afterCarriageReturn = false;
          if (char === "\n") continue;
        }
        if (char === "\r" || char === "\n") {
          const keepReading = processLine();
          line = "";
          afterCarriageReturn = char === "\r";
          if (!keepReading) return;
        } else {
          line += char;
          if (line.length > 262_144) throw new Error("Live update message is too large.");
        }
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      reader.releaseLock();
    }
  }
}

export function monitorAccessLogs(token: string, query: LogQuery, callbacks: MonitorCallbacks) {
  let stopped = false;
  let loading = false;
  let dirty = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = 10_000;
  const controller = new AbortController();

  function stop() {
    stopped = true;
    controller.abort();
    if (retry) clearTimeout(retry);
    if (refreshTimer) clearTimeout(refreshTimer);
  }
  const endSession = () => {
    if (stopped) return;
    stop();
    callbacks.onUnauthorized();
  };

  const load = async () => {
    if (stopped || loading) return;
    loading = true;
    dirty = false;
    callbacks.onLoading(true);
    try {
      const page = await listAccessLogs(token, query, controller.signal);
      if (!stopped) {
        callbacks.onPage(page);
        callbacks.onError("");
      }
    } catch (error) {
      if (!stopped) {
        if (error instanceof AccessLogError && error.status === 401) endSession();
        else callbacks.onError(error instanceof Error ? error.message : "Could not load access records.");
      }
    } finally {
      loading = false;
      if (!stopped) {
        callbacks.onLoading(false);
        if (dirty) scheduleLoad();
      }
    }
  };
  const scheduleLoad = () => {
    dirty = true;
    if (!loading && !refreshTimer) {
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void load();
      }, 200);
    }
  };
  const connect = async () => {
    if (stopped) return;
    const streamController = new AbortController();
    const abortStream = () => streamController.abort();
    controller.signal.addEventListener("abort", abortStream, { once: true });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      streamController.abort();
    }, 15_000);
    try {
      const response = await fetch("/api/v1/access-logs/stream", {
        headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
        credentials: "same-origin",
        signal: streamController.signal,
      });
      if (stopped) return;
      if (response.status === 401) {
        endSession();
        return;
      }
      if (!response.ok) throw new Error(`Live updates are unavailable (HTTP ${response.status}).`);
      if (!/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") || !response.body) {
        throw new Error("The server returned an invalid live updates stream.");
      }
      await readStream(response.body, streamController.signal, (event) => {
        if (stopped) return false;
        if (event === "ready") {
          clearTimeout(timeout);
          retryDelay = 10_000;
          callbacks.onConnection("live");
          scheduleLoad();
        } else if (event === "access-log" || event === "risk-update" || event === "reload") {
          scheduleLoad();
        } else if (event === "session-ended") {
          endSession();
          return false;
        } else if (event === "resync") {
          return false;
        }
        return true;
      });
    } catch (error) {
      if (!stopped && !timedOut) callbacks.onError(error instanceof Error ? error.message : "Cannot open live updates.");
    } finally {
      clearTimeout(timeout);
      controller.signal.removeEventListener("abort", abortStream);
    }
    if (stopped) return;
    if (timedOut) callbacks.onError("Live updates timed out while connecting.");
    callbacks.onConnection("reconnecting");
    scheduleLoad();
    retry = setTimeout(() => void connect(), retryDelay);
    retryDelay = Math.min(retryDelay * 2, 30_000);
  };
  callbacks.onConnection("connecting");
  void connect();
  return {
    refresh: scheduleLoad,
    stop,
  };
}
