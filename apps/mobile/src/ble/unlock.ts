export type UnlockOutcome =
  | { kind: "granted"; message: string }
  | { kind: "offline"; message: string }
  | { kind: "denied"; message: string }
  | { kind: "error"; message: string }
  | { kind: "unknown"; message: string };

// SW-T42: how long each step of one unlock took, for the bench latency measurement (target: under 2 s from the
// phone to the door's unlock signal). A step that did not happen is null. resultMs ends when the door's
// unlock_result notification arrives; the firmware sends "granted" only after it has switched the relay on.
export type UnlockTiming = {
  outcome: UnlockOutcome["kind"];
  totalMs: number;
  notifyReadyMs: number | null;
  statusMs: number | null;
  challengeMs: number | null;
  credentialMs: number | null;
  credentialAttempts: number;
  resultMs: number | null;
  // MTU the phone reported for this connection (OQ-7). Set by the BLE adapter; absent in other callers.
  mtu?: number | null;
};

type Status = { state: "ready" | "busy" | "error"; device_ref: number; door_ble_id: number };
type Subscription = { waitUntilReady: (signal: AbortSignal) => Promise<void>; remove: () => void };
type Dependencies = {
  readStatus: () => Promise<Status>;
  readChallenge: () => Promise<{ challenge: string }>;
  // requestId is sent with the credential request so a retry gets the same credential back (SW-T40).
  issue: (doorBleId: number, challenge: string, requestId: string, signal: AbortSignal) => Promise<Response>;
  requestId: () => string;
  subscribe: (onValue: (value: string | null) => void, onError: () => void) => Subscription;
  write: (payload: string) => Promise<void>;
  onPendingWrite?: (outcome: UnlockOutcome) => void;
  issueTimeoutMs?: number;
  responseTimeoutMs?: number;
  // SW-T40 retry of the credential request (before anything is written to the door).
  issueRetryDelaysMs?: number[];
  issueBudgetMs?: number;
  now?: () => number;
  // SW-T42: called once per unlock, after the outcome is known. Must not throw (errors are ignored).
  onTiming?: (timing: UnlockTiming) => void;
};

const UNKNOWN: UnlockOutcome = {
  kind: "unknown",
  message: "The unlock result is unknown. Check the door before trying again.",
};
const CANCELLED: UnlockOutcome = {
  kind: "error",
  message: "Unlock cancelled before sending to the door. A key may have been issued; wait a minute before trying again.",
};
const FAILED: UnlockOutcome = {
  kind: "error",
  message: "Could not complete the unlock request. A key may have been issued; wait a minute before trying again.",
};

const OFFLINE: UnlockOutcome = {
  kind: "offline",
  message: "No internet connection. The phone needs a connection to get a door key. Connect and try again.",
};
const OFFLINE_STATUS = -1;
// The door accepts a challenge for at least 40 s after it is read (20 s rotation, current + two previous), and the
// credential still has to be written after it is issued, so retries stop 30 s after the challenge was read.
const ISSUE_TIMEOUT_MS = 8_000;
const ISSUE_RETRY_DELAYS_MS = [500, 1_500];
const ISSUE_BUDGET_MS = 30_000;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

class IssueTimeout extends Error {}
type IssueResult = { status: number; body: unknown; retryAfterMs: number };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function untilCancelled<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void = () => undefined;
  const cancellation = new Promise<never>((_, reject) => {
    abort = () => reject(new Error("cancelled"));
    signal.addEventListener("abort", abort);
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([work, cancellation]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function parseResult(encoded: string | null, requestId: string): UnlockOutcome | null {
  let value: unknown;
  try {
    if (!encoded) return UNKNOWN;
    value = JSON.parse(atob(encoded));
  } catch {
    return UNKNOWN;
  }
  if (!isObject(value) || typeof value.request_id !== "string") return UNKNOWN;
  if (value.request_id !== requestId) return null;
  if (value.version !== 1 || value.type !== "unlock_result") return UNKNOWN;
  if (value.result === "granted" && value.reason === null) {
    return { kind: "granted", message: "The device reported an unlock. Check the door." };
  }
  if (value.result === "denied" && typeof value.reason === "string" &&
      ["invalid_payload", "expired_credential", "not_authorized", "replayed_request", "device_busy"].includes(value.reason)) {
    return { kind: "denied", message: "The device denied access." };
  }
  if (value.result === "error" && typeof value.reason === "string" && value.reason.length > 0) {
    return UNKNOWN;
  }
  return UNKNOWN;
}

// SW-T40: the credential request is retried with the same requestId and challenge when it may not have reached the
// backend or its answer was lost: no network (fetch rejects with TypeError), no answer within the timeout, 5xx, or
// 429. The backend returns the credential it already issued for that requestId, so a lost response no longer
// means waiting a minute for OUTSTANDING_CREDENTIAL. Nothing has been written to the door at this point, so a retry
// cannot open it twice. Anything after the write starts is still never retried (unknown outcome).
// Returns the last status, or OFFLINE_STATUS when every attempt failed because the phone could not reach the server.
async function issueWithRetry(
  doorBleId: number,
  challenge: string,
  requestId: string,
  signal: AbortSignal,
  deps: Dependencies,
  stop: () => boolean,
): Promise<IssueResult> {
  const now = deps.now ?? Date.now;
  const delays = deps.issueRetryDelaysMs ?? ISSUE_RETRY_DELAYS_MS;
  const deadline = now() + (deps.issueBudgetMs ?? ISSUE_BUDGET_MS);
  let onlyNetworkErrors = true;
  let last: IssueResult = { status: 0, body: null, retryAfterMs: 0 };
  for (let attempt = 0; ; attempt += 1) {
    if (signal.aborted) throw new Error("cancelled");
    let retryAfterMs = 0;
    try {
      last = await issueOnce(doorBleId, challenge, requestId, signal, deps,
        Math.min(deps.issueTimeoutMs ?? ISSUE_TIMEOUT_MS, Math.max(1, deadline - now())));
      if (!RETRY_STATUSES.has(last.status)) return last;
      onlyNetworkErrors = false;
      retryAfterMs = last.retryAfterMs;
    } catch (error) {
      if (signal.aborted) throw error;
      // TypeError is how fetch reports "no network / server unreachable" (React Native and the WHATWG spec).
      // A session error or anything else from the auth layer is not retried.
      if (error instanceof IssueTimeout) onlyNetworkErrors = false;
      else if (!(error instanceof TypeError)) throw error;
      last = { status: 0, body: null, retryAfterMs: 0 };
    }
    const wait = Math.max(delays[attempt] ?? Infinity, retryAfterMs);
    if (attempt >= delays.length || now() + wait >= deadline) break;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await untilCancelled(new Promise((resolve) => { timer = setTimeout(resolve, wait); }), signal);
    } finally {
      clearTimeout(timer);
    }
    // The door connection or its notifications failed meanwhile: a credential could not be delivered anyway.
    if (stop()) return { status: 0, body: null, retryAfterMs: 0 };
  }
  return onlyNetworkErrors ? { status: OFFLINE_STATUS, body: null, retryAfterMs: 0 } : last;
}

async function issueOnce(
  doorBleId: number,
  challenge: string,
  requestId: string,
  signal: AbortSignal,
  deps: Dependencies,
  timeoutMs: number,
): Promise<IssueResult> {
  const issuance = new AbortController();
  let rejectCancellation: (error: Error) => void = () => undefined;
  const cancellation = new Promise<never>((_, reject) => { rejectCancellation = reject; });
  const cancelIssuance = () => {
    issuance.abort();
    rejectCancellation(new Error("credential issuance cancelled"));
  };
  signal.addEventListener("abort", cancelIssuance);
  if (signal.aborted) cancelIssuance();
  let issueTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await deps.issue(doorBleId, challenge, requestId, issuance.signal);
        const retryAfter = Number(response.headers?.get?.("retry-after"));
        return {
          status: response.status,
          body: response.status === 201 ? await response.json() : null,
          retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : 0,
        };
      })(),
      new Promise<never>((_, reject) => {
        issueTimer = setTimeout(() => {
          issuance.abort();
          reject(new IssueTimeout("credential issuance timed out"));
        }, timeoutMs);
      }),
      cancellation,
    ]);
  } finally {
    if (issueTimer) clearTimeout(issueTimer);
    signal.removeEventListener("abort", cancelIssuance);
  }
}

export async function unlockDoor(
  doorBleId: number,
  signal: AbortSignal,
  deps: Dependencies,
): Promise<UnlockOutcome> {
  const clock = deps.now ?? Date.now;
  const started = clock();
  const marks: Partial<Record<"ready" | "status" | "challenge" | "credential" | "write" | "result", number>> = {};
  let credentialAttempts = 0;
  const outcome = await unlockSteps(doorBleId, signal, {
    ...deps,
    issue: (...args) => {
      credentialAttempts += 1;
      return deps.issue(...args);
    },
  }, (step) => { marks[step] = clock(); });
  if (deps.onTiming) {
    const between = (from: number | undefined, to: number | undefined) =>
      from === undefined || to === undefined ? null : to - from;
    try {
      deps.onTiming({
        outcome: outcome.kind,
        totalMs: clock() - started,
        notifyReadyMs: between(started, marks.ready),
        statusMs: between(marks.ready, marks.status),
        challengeMs: between(marks.status, marks.challenge),
        credentialMs: between(marks.challenge, marks.credential),
        credentialAttempts,
        resultMs: between(marks.write, marks.result),
      });
    } catch {
      // Timing is diagnostics only; it never changes the unlock outcome.
    }
  }
  return outcome;
}

async function unlockSteps(
  doorBleId: number,
  signal: AbortSignal,
  deps: Dependencies,
  mark: (step: "ready" | "status" | "challenge" | "credential" | "write" | "result") => void,
): Promise<UnlockOutcome> {
  let writeStarted = false;
  let notificationFailed = false;
  let subscription: Subscription | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let settle: ((outcome: UnlockOutcome) => void) | undefined;
  let currentRequestId = "";
  let writeCompleted = false;
  let writeSettled = false;
  let receivedResult: UnlockOutcome | null = null;
  const cancelled = () => {
    if (signal.aborted) throw new Error("cancelled");
  };
  const onAbort = () => settle?.(UNKNOWN);
  signal.addEventListener("abort", onAbort);

  try {
    cancelled();
    subscription = deps.subscribe((value) => {
      if (!writeStarted) return;
      const result = parseResult(value, currentRequestId);
      if (result) {
        if (result.kind === "unknown" || writeCompleted) settle?.(result);
        else receivedResult = result;
      }
    }, () => {
      notificationFailed = true;
      if (writeStarted) settle?.(UNKNOWN);
    });
    await subscription.waitUntilReady(signal);
    mark("ready");
    cancelled();
    if (notificationFailed) return FAILED;
    const status = await untilCancelled(deps.readStatus(), signal);
    mark("status");
    cancelled();
    if (status.door_ble_id !== doorBleId || status.state !== "ready") {
      return { kind: "error", message: "The connected door is not ready or its identifier changed." };
    }
    currentRequestId = deps.requestId();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(currentRequestId)) {
      return FAILED;
    }
    const challenge = await untilCancelled(deps.readChallenge(), signal);
    mark("challenge");
    cancelled();
    if (notificationFailed) return FAILED;
    const issueResult = await issueWithRetry(doorBleId, challenge.challenge, currentRequestId, signal, deps,
      () => notificationFailed);
    mark("credential");
    cancelled();
    if (issueResult.status === 403) {
      return { kind: "denied", message: "The access service denied the request. A previously issued key may require waiting a minute." };
    }
    if (issueResult.status === OFFLINE_STATUS) return OFFLINE;
    if (issueResult.status !== 201) return FAILED;
    const issued = issueResult.body;
    if (
      !isObject(issued) || issued.decision !== "GRANTED" || issued.reasonCode !== "OK" ||
      !isObject(issued.credential) || typeof issued.credential.blob !== "string" ||
      !/^[A-Za-z0-9_-]{107}$/.test(issued.credential.blob)
    ) return FAILED;
    if (notificationFailed) return FAILED;

    const payload = JSON.stringify({
      version: 1,
      type: "unlock_request",
      request_id: currentRequestId,
      device_ref: status.device_ref,
      door_ble_id: status.door_ble_id,
      credential: issued.credential.blob,
    });
    cancelled();
    const result = new Promise<UnlockOutcome>((resolve) => {
      settle = resolve;
      timeout = setTimeout(() => resolve(UNKNOWN), deps.responseTimeoutMs ?? 5_000);
    });
    writeStarted = true;
    mark("write");
    const write = deps.write(payload).then(
      () => {
        writeSettled = true;
        writeCompleted = true;
        if (receivedResult) settle?.(receivedResult);
      },
      () => {
        writeSettled = true;
        settle?.(UNKNOWN);
      },
    );
    const outcome = await result;
    mark("result");
    if (!writeSettled) {
      try {
        deps.onPendingWrite?.(outcome);
      } catch {
        console.warn("Could not display the pending Bluetooth write warning.");
      }
      await write;
    }
    return outcome;
  } catch {
    return writeStarted ? UNKNOWN : signal.aborted ? CANCELLED : FAILED;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (timeout) clearTimeout(timeout);
    subscription?.remove();
  }
}
