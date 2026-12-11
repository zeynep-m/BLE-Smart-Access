import type { DiscoveredDoor } from "./discovery";
import type { UnlockOutcome } from "./unlock";

export type DoorConnectionState = {
  status: "idle" | "connecting" | "connected" | "disconnecting" | "error" | "cleanup-error";
  door: DiscoveredDoor | null;
  error: string | null;
};

type Dependencies<Device> = {
  pauseDiscovery: () => Promise<boolean>;
  connect: (deviceId: string) => Promise<Device>;
  discover: (device: Device) => Promise<Device>;
  readStatus: (device: Device, doorBleId: number) => Promise<{ state: "ready" | "busy" | "error" }>;
  readChallenge: (device: Device) => Promise<unknown>;
  watchDisconnect: (deviceId: string, callback: (error: unknown) => void) => () => void;
  disconnect: (deviceId: string) => Promise<void>;
  unlock?: (device: Device, door: DiscoveredDoor, signal: AbortSignal, onPendingWrite?: (outcome: UnlockOutcome) => void) => Promise<UnlockOutcome>;
  onChange: (state: DoorConnectionState) => void;
  onError: (error: unknown) => void;
};

const CLEANUP_TIMEOUT_MS = 5_000;

class ConnectionCancelled extends Error {}

type ConnectionAttempt = {
  result: "pending" | "connected" | "failed";
  settled: Promise<void>;
  cancelled: boolean;
  needsDisconnect: boolean;
  disconnecting: Promise<void> | null;
};

function waitForAttempt<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new ConnectionCancelled());
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener("abort", abort, { once: true });
    }
    operation.then(
      (value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); },
    );
  });
}

function waitForCleanup<T>(operation: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Bluetooth cleanup timed out")), CLEANUP_TIMEOUT_MS);
    operation.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

export function createDoorConnectionController<Device>(deps: Dependencies<Device>) {
  let state: DoorConnectionState = { status: "idle", door: null, error: null };
  let generation = 0;
  let disposed = false;
  let activeDoor: DiscoveredDoor | null = null;
  let activeDevice: Device | null = null;
  let unlockAbort: AbortController | null = null;
  let unlockFinished: Promise<void> | null = null;
  let attemptAbort: AbortController | null = null;
  let attempt: ConnectionAttempt | null = null;
  let unwatch: (() => void) | null = null;
  let queue = Promise.resolve();

  const publish = (next: DoorConnectionState) => {
    state = next;
    if (!disposed) deps.onChange(next);
  };
  const current = (id: number) => !disposed && generation === id;
  const cleanup = async () => {
    activeDevice = null;
    unwatch?.();
    unwatch = null;
    if (!activeDoor) return;
    const door = activeDoor;
    const currentAttempt = attempt;
    if (!currentAttempt) throw new Error("Bluetooth connection state is inconsistent");
    const disconnect = async () => {
      if (!currentAttempt.disconnecting) {
        currentAttempt.disconnecting = deps.disconnect(door.deviceId).then(
          () => {
            currentAttempt.cancelled = true;
            currentAttempt.needsDisconnect = false;
            currentAttempt.disconnecting = null;
          },
          (error: unknown) => {
            currentAttempt.disconnecting = null;
            throw error;
          },
        );
      }
      await waitForCleanup(currentAttempt.disconnecting);
    };
    if (currentAttempt.disconnecting) await waitForCleanup(currentAttempt.disconnecting);
    if (currentAttempt.result !== "failed" && !currentAttempt.cancelled) await disconnect();
    if (currentAttempt.result === "pending") await waitForCleanup(currentAttempt.settled);
    if (currentAttempt.needsDisconnect) await disconnect();
    if (activeDoor === door) {
      activeDoor = null;
      attempt = null;
    }
  };
  const enqueue = (operation: () => Promise<void>, recover = false) => {
    queue = queue.then(operation, recover ? operation : undefined).catch((error: unknown) => {
      deps.onError(error);
      if (disposed) throw error;
      publish({ status: "cleanup-error", door: activeDoor, error: "Bluetooth disconnection failed. Retry disconnecting before scanning." });
    });
    return queue;
  };

  const connect = (door: DiscoveredDoor) => {
    if (disposed || !["idle", "error"].includes(state.status)) return;
    const id = ++generation;
    const abort = new AbortController();
    attemptAbort = abort;
    publish({ status: "connecting", door, error: null });
    void enqueue(async () => {
      let success = false;
      let failed = false;
      try {
        await cleanup();
        if (!(await deps.pauseDiscovery())) throw new Error("Bluetooth scanning could not be stopped");
        if (!current(id)) return;
        activeDoor = door;
        const currentAttempt: ConnectionAttempt = {
          result: "pending",
          settled: Promise.resolve(),
          cancelled: false,
          needsDisconnect: false,
          disconnecting: null,
        };
        attempt = currentAttempt;
        const connecting = Promise.resolve().then(() => {
          if (abort.signal.aborted) throw new ConnectionCancelled();
          return deps.connect(door.deviceId);
        });
        currentAttempt.settled = connecting.then(
          () => {
            currentAttempt.result = "connected";
            if (abort.signal.aborted) {
              if (currentAttempt.cancelled) currentAttempt.needsDisconnect = true;
              void enqueue(async () => {
                if (attempt === currentAttempt) await cleanup();
              }, true).catch((error: unknown) => deps.onError(error));
            }
          },
          () => { currentAttempt.result = "failed"; },
        );
        const connected = await waitForAttempt(connecting, abort.signal);
        if (!current(id)) return;
        const device = await waitForAttempt(deps.discover(connected), abort.signal);
        if (!current(id)) return;
        unwatch = deps.watchDisconnect(door.deviceId, (error) => {
          if (!current(id)) return;
          generation++;
          unlockAbort?.abort();
          activeDevice = null;
          abort.abort();
          activeDoor = null;
          attempt = null;
          if (error) deps.onError(error);
          publish({ status: "disconnecting", door, error: null });
          void enqueue(async () => {
            await cleanup();
            if (!disposed && generation === id + 1) {
              publish({ status: "error", door: null, error: "The door disconnected. Scan and try again." });
            }
          });
        });
        if (!current(id)) return;
        const status = await waitForAttempt(deps.readStatus(device, door.doorBleId), abort.signal);
        if (!current(id)) return;
        if (status.state !== "ready") throw new Error(`Door status is ${status.state}`);
        await waitForAttempt(deps.readChallenge(device), abort.signal);
        if (!current(id)) return;
        success = true;
        activeDevice = device;
        publish({ status: "connected", door, error: null });
      } catch (error) {
        if (!(error instanceof ConnectionCancelled)) {
          deps.onError(error);
          failed = true;
        }
      } finally {
        if (!success) await cleanup();
      }
      if (failed && current(id)) {
        publish({ status: "error", door: null, error: "Could not connect to this door or read its status. Try again." });
      }
    });
  };

  const disconnect = () => {
    if (disposed) return queue;
    if (state.status === "idle" || state.status === "disconnecting") return queue;
    const id = ++generation;
    unlockAbort?.abort();
    attemptAbort?.abort();
    publish({ status: "disconnecting", door: state.door, error: null });
    return enqueue(async () => {
      if (state.status === "cleanup-error") return;
      await cleanup();
      if (current(id)) publish({ status: "idle", door: null, error: null });
    });
  };

  const dispose = () => {
    if (disposed) return queue;
    disposed = true;
    generation++;
    unlockAbort?.abort();
    attemptAbort?.abort();
    return enqueue(async () => {
      await cleanup();
      await unlockFinished;
    });
  };

  const unlock = async (sessionSignal: AbortSignal, onPendingWrite?: (outcome: UnlockOutcome) => void): Promise<UnlockOutcome> => {
    if (disposed || state.status !== "connected" || !activeDoor || !activeDevice ||
        !deps.unlock || unlockAbort || sessionSignal.aborted) {
      return { kind: "error", message: "Connect to a ready door and sign in before unlocking." };
    }
    const attempt = new AbortController();
    unlockAbort = attempt;
    const abort = () => attempt.abort();
    sessionSignal.addEventListener("abort", abort);
    if (sessionSignal.aborted) abort();
    try {
      const operation = deps.unlock(activeDevice, activeDoor, attempt.signal, onPendingWrite);
      unlockFinished = operation.then(() => undefined, () => undefined);
      return await operation;
    } finally {
      sessionSignal.removeEventListener("abort", abort);
      if (unlockAbort === attempt) {
        unlockAbort = null;
        unlockFinished = null;
      }
    }
  };

  return { connect, disconnect, dispose, unlock };
}
