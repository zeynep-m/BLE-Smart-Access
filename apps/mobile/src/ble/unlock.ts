export type UnlockOutcome =
  | { kind: "granted"; message: string }
  | { kind: "denied"; message: string }
  | { kind: "error"; message: string }
  | { kind: "unknown"; message: string };

type Status = { state: "ready" | "busy" | "error"; device_ref: number; door_ble_id: number };
type Subscription = { waitUntilReady: (signal: AbortSignal) => Promise<void>; remove: () => void };
type Dependencies = {
  readStatus: () => Promise<Status>;
  readChallenge: () => Promise<{ challenge: string }>;
  issue: (doorBleId: number, challenge: string, signal: AbortSignal) => Promise<Response>;
  requestId: () => string;
  subscribe: (onValue: (value: string | null) => void, onError: () => void) => Subscription;
  write: (payload: string) => Promise<void>;
  onPendingWrite?: (outcome: UnlockOutcome) => void;
  issueTimeoutMs?: number;
  responseTimeoutMs?: number;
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

export async function unlockDoor(
  doorBleId: number,
  signal: AbortSignal,
  deps: Dependencies,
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
    cancelled();
    if (notificationFailed) return FAILED;
    const status = await untilCancelled(deps.readStatus(), signal);
    cancelled();
    if (status.door_ble_id !== doorBleId || status.state !== "ready") {
      return { kind: "error", message: "The connected door is not ready or its identifier changed." };
    }
    currentRequestId = deps.requestId();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(currentRequestId)) {
      return FAILED;
    }
    const challenge = await untilCancelled(deps.readChallenge(), signal);
    cancelled();
    if (notificationFailed) return FAILED;
    const issuance = new AbortController();
    let rejectCancellation: (error: Error) => void = () => undefined;
    const cancellation = new Promise<never>((_, reject) => { rejectCancellation = reject; });
    const cancelIssuance = () => {
      issuance.abort();
      rejectCancellation(new Error("credential issuance cancelled"));
    };
    signal.addEventListener("abort", cancelIssuance);
    let issueTimer: ReturnType<typeof setTimeout> | undefined;
    let issueResult: { status: number; body: unknown };
    try {
      cancelled();
      issueResult = await Promise.race([
        (async () => {
          const response = await deps.issue(doorBleId, challenge.challenge, issuance.signal);
          return {
            status: response.status,
            body: response.status === 201 ? await response.json() : null,
          };
        })(),
        new Promise<never>((_, reject) => {
          issueTimer = setTimeout(() => {
            issuance.abort();
            reject(new Error("credential issuance timed out"));
          }, deps.issueTimeoutMs ?? 15_000);
        }),
        cancellation,
      ]);
    } finally {
      if (issueTimer) clearTimeout(issueTimer);
      signal.removeEventListener("abort", cancelIssuance);
    }
    cancelled();
    if (issueResult.status === 403) {
      return { kind: "denied", message: "The access service denied the request. A previously issued key may require waiting a minute." };
    }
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
