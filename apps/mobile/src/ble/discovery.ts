export type DiscoveredDoor = {
  deviceId: string;
  doorBleId: number;
  name: string | null;
};

export type DiscoveryState = {
  status: "idle" | "scanning" | "complete" | "error";
  doors: DiscoveredDoor[];
  error: string | null;
};

type StopScan = () => Promise<void>;

type DiscoveryDependencies<Device> = {
  startScan: (onDevice: (device: Device) => boolean, onError: (error: unknown) => void) => {
    started: Promise<void>;
    stop: StopScan;
  };
  parseDevice: (device: Device) => DiscoveredDoor | null;
  onChange: (state: DiscoveryState) => void;
  onCleanupError: (error: unknown) => void;
  scanDurationMs: number;
};

export function createDiscoveryController<Device>(deps: DiscoveryDependencies<Device>) {
  let state: DiscoveryState = { status: "idle", doors: [], error: null };
  let generation = 0;
  let disposed = false;
  let stopScan: StopScan | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let queue = Promise.resolve();

  const publish = (next: DiscoveryState) => {
    state = next;
    if (!disposed) deps.onChange(next);
  };
  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const enqueue = (operation: () => Promise<void>) => {
    queue = queue.then(operation).catch((error: unknown) => {
      deps.onCleanupError(error);
      if (!disposed) publish({ status: "error", doors: [], error: "Bluetooth scanning could not be stopped. Try again." });
    });
    return queue;
  };
  const stop = async () => {
    if (!stopScan) return;
    const cleanup = stopScan;
    await cleanup();
    if (stopScan === cleanup) stopScan = null;
  };
  const fail = (id: number, error: unknown) => {
    if (disposed || id !== generation) return;
    generation++;
    clearTimer();
    deps.onCleanupError(error);
    publish({ status: "error", doors: [], error: "Bluetooth scanning failed. Check Bluetooth and try again." });
    void enqueue(stop);
  };

  const start = () => {
    if (disposed) return;
    const id = ++generation;
    clearTimer();
    publish({ status: "scanning", doors: [], error: null });
    void enqueue(async () => {
      await stop();
      if (disposed || id !== generation) return;
      try {
        const scan = deps.startScan(
          (device) => {
            if (disposed || id !== generation) return false;
            const door = deps.parseDevice(device);
            if (!door) return false;
            if (!state.doors.some((item) => item.deviceId === door.deviceId)) {
              publish({ ...state, doors: [...state.doors, door] });
            }
            return true;
          },
          (error) => fail(id, error),
        );
        stopScan = scan.stop;
        await scan.started;
        if (disposed || id !== generation) {
          await stop();
          return;
        }
        publish({ ...state, status: "scanning", error: null });
        timer = setTimeout(() => {
          if (disposed || id !== generation) return;
          generation++;
          timer = null;
          void enqueue(async () => {
            await stop();
            if (!disposed && generation === id + 1) publish({ ...state, status: "complete" });
          });
        }, deps.scanDurationMs);
      } catch (error) {
        if (disposed || id !== generation) deps.onCleanupError(error);
        else fail(id, error);
      }
    });
  };

  const pause = () => {
    if (disposed) return Promise.resolve(false);
    generation++;
    clearTimer();
    publish({ status: "idle", doors: [], error: null });
    return enqueue(stop).then(() => stopScan === null);
  };

  const dispose = () => {
    if (disposed) return queue;
    disposed = true;
    generation++;
    clearTimer();
    return enqueue(stop);
  };

  return { start, pause, dispose };
}
