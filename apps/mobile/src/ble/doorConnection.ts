import type { DiscoveredDoor } from "./discovery";
import type { UnlockOutcome } from "./unlock";

export type DoorConnectionState = {
  status: "idle" | "connecting" | "connected" | "disconnecting" | "error" | "cleanup-error";
  door: DiscoveredDoor | null;
  error: string | null;
};

type Dependencies<Device> = {
  pauseDiscovery: () => Promise<boolean>;
  connect: (deviceId: string, onConnected: () => void) => Promise<Device>;
  readStatus: (device: Device, doorBleId: number) => Promise<{ state: "ready" | "busy" | "error" }>;
  readChallenge: (device: Device) => Promise<unknown>;
  watchDisconnect: (deviceId: string, callback: (error: unknown) => void) => () => void;
  disconnect: (deviceId: string) => Promise<void>;
  unlock?: (device: Device, door: DiscoveredDoor, signal: AbortSignal) => Promise<UnlockOutcome>;
  onChange: (state: DoorConnectionState) => void;
  onError: (error: unknown) => void;
};

export function createDoorConnectionController<Device>(deps: Dependencies<Device>) {
  let state: DoorConnectionState = { status: "idle", door: null, error: null };
  let generation = 0;
  let disposed = false;
  let activeDoor: DiscoveredDoor | null = null;
  let activeDevice: Device | null = null;
  let unlockAbort: AbortController | null = null;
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
    await deps.disconnect(door.deviceId);
    if (activeDoor === door) activeDoor = null;
  };
  const enqueue = (operation: () => Promise<void>) => {
    queue = queue.then(operation).catch((error: unknown) => {
      deps.onError(error);
      publish({ status: "cleanup-error", door: activeDoor, error: "Bluetooth disconnection failed. Retry disconnecting before scanning." });
    });
    return queue;
  };

  const connect = (door: DiscoveredDoor) => {
    if (disposed || !["idle", "error"].includes(state.status)) return;
    const id = ++generation;
    publish({ status: "connecting", door, error: null });
    void enqueue(async () => {
      let success = false;
      let failed = false;
      try {
        await cleanup();
        if (!(await deps.pauseDiscovery())) throw new Error("Bluetooth scanning could not be stopped");
        if (!current(id)) return;
        const device = await deps.connect(door.deviceId, () => { activeDoor = door; });
        if (!current(id)) return;
        unwatch = deps.watchDisconnect(door.deviceId, (error) => {
          if (!current(id)) return;
          generation++;
          unlockAbort?.abort();
          activeDevice = null;
          activeDoor = null;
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
        const status = await deps.readStatus(device, door.doorBleId);
        if (!current(id)) return;
        if (status.state !== "ready") throw new Error(`Door status is ${status.state}`);
        await deps.readChallenge(device);
        if (!current(id)) return;
        success = true;
        activeDevice = device;
        publish({ status: "connected", door, error: null });
      } catch (error) {
        deps.onError(error);
        failed = true;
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
    publish({ status: "disconnecting", door: state.door, error: null });
    return enqueue(async () => {
      await cleanup();
      if (current(id)) publish({ status: "idle", door: null, error: null });
    });
  };

  const dispose = () => {
    if (disposed) return queue;
    disposed = true;
    generation++;
    unlockAbort?.abort();
    return enqueue(cleanup);
  };

  const unlock = async (sessionSignal: AbortSignal): Promise<UnlockOutcome> => {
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
      return await deps.unlock(activeDevice, activeDoor, attempt.signal);
    } finally {
      sessionSignal.removeEventListener("abort", abort);
      if (unlockAbort === attempt) unlockAbort = null;
    }
  };

  return { connect, disconnect, dispose, unlock };
}
