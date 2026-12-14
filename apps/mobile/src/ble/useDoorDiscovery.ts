import { useFocusEffect, useIsFocused } from "@react-navigation/native";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import { BleManager, State, type Device } from "react-native-ble-plx";
import { useAuth } from "../auth/AuthProvider";
import { connectToAccessDevice, disconnectAccessDevice } from "./connection";
import { createDiscoveryController, type DiscoveredDoor, type DiscoveryState } from "./discovery";
import { createDoorConnectionController, type DoorConnectionState } from "./doorConnection";
import { BleProtocolError, readAdvertisedDoorBleId, readDeviceStatus, readFreshChallenge } from "./identity";
import { isBluetoothReady, observeBluetoothState } from "./permissions";
import { startAccessDeviceScan } from "./scanner";
import type { UnlockOutcome, UnlockTiming } from "./unlock";
import { unlockConnectedDoor } from "./unlockAdapter";

type Controller = ReturnType<typeof createDiscoveryController<Device>>;
type ConnectionController = ReturnType<typeof createDoorConnectionController<Device>>;
const initialDiscovery: DiscoveryState = { status: "idle", doors: [], error: null };
const initialConnection: DoorConnectionState = { status: "idle", door: null, error: null };
let managerCleanup = Promise.resolve();
let managerCleanupPending = false;

// SW-T42: the last unlock's step timings and how long the door connection took, shown on the bench screen and logged
// as "[SW-T42] unlock timing" so a bench run can be recorded without Xcode.
export type UnlockMeasurement = UnlockTiming & { connectMs: number | null };
export type UnlockView = (UnlockOutcome & { measurement?: UnlockMeasurement | null }) | { kind: "working"; message: string };

export function useDoorDiscovery(onConnectionChange?: (state: DoorConnectionState) => void) {
  const { authenticatedPost, getSessionSignal } = useAuth();
  const isFocused = useIsFocused();
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [bluetoothState, setBluetoothState] = useState<State>(State.Unknown);
  const [bluetoothError, setBluetoothError] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<DiscoveryState>(initialDiscovery);
  const [controller, setController] = useState<Controller | null>(null);
  const [connection, setConnection] = useState<DoorConnectionState>(initialConnection);
  const [connectionController, setConnectionController] = useState<ConnectionController | null>(null);
  const connectionRef = useRef<ConnectionController | null>(null);
  const mounted = useRef(true);
  const unlockInProgress = useRef(false);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [unlockState, setUnlockState] = useState<UnlockView | null>(null);
  const connectStartedAt = useRef<number | null>(null);
  const lastConnectMs = useRef<number | null>(null);
  const lastTiming = useRef<UnlockMeasurement | null>(null);
  const unlockEnabled = Platform.OS === "ios" && process.env.EXPO_PUBLIC_ENABLE_BENCH_UNLOCK === "true";

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") void connectionRef.current?.disconnect();
      setForeground(state === "active");
    });
    return () => subscription.remove();
  }, []);

  useFocusEffect(useCallback(() => () => {
    void connectionRef.current?.disconnect();
  }, []));

  useEffect(() => {
    mounted.current = true;
    let active = true;
    let manager: BleManager | null = null;
    let discoveryController: Controller | null = null;
    let doorController: ConnectionController | null = null;
    let unsubscribe: (() => void) | null = null;

    const initialize = async () => {
      try {
        if (managerCleanupPending) {
          setBluetoothError("Waiting for Bluetooth cleanup. If it does not finish, stop testing and check the door.");
          onConnectionChange?.({ status: "disconnecting", door: null, error: null });
        }
        await managerCleanup;
        if (!active) return;
        setBluetoothError(null);
        manager = new BleManager();
        const currentManager = manager;
        discoveryController = createDiscoveryController<Device>({
          startScan: (onDevice, onError) => startAccessDeviceScan(currentManager, onDevice, onError),
          parseDevice: (device) => {
            try {
              return {
                deviceId: device.id,
                doorBleId: readAdvertisedDoorBleId(device),
                name: device.localName || device.name || null,
              };
            } catch (error) {
              if (error instanceof BleProtocolError) return null;
              throw error;
            }
          },
          onChange: (state) => { if (active) setDiscovery(state); },
          onCleanupError: (error) => console.warn("Bluetooth discovery error", error),
          scanDurationMs: 10_000,
        });
        const currentDiscovery = discoveryController;
        doorController = createDoorConnectionController<Device>({
          pauseDiscovery: () => currentDiscovery.pause(),
          connect: (deviceId) => connectToAccessDevice(currentManager, deviceId),
          discover: (device) => device.discoverAllServicesAndCharacteristics(),
          readStatus: readDeviceStatus,
          readChallenge: readFreshChallenge,
          watchDisconnect: (deviceId, callback) => {
            const subscription = currentManager.onDeviceDisconnected(deviceId, (error) => callback(error));
            return () => subscription.remove();
          },
          disconnect: (deviceId) => disconnectAccessDevice(currentManager, deviceId),
          unlock: (device, door, signal, onPendingWrite) =>
            unlockConnectedDoor(currentManager, device, door.doorBleId, authenticatedPost, signal, onPendingWrite,
              (timing) => {
                lastTiming.current = { ...timing, connectMs: lastConnectMs.current };
                console.info("[SW-T42] unlock timing", JSON.stringify(lastTiming.current));
              }),
          onChange: (state) => {
            if (state.status === "connected" && connectStartedAt.current !== null) {
              lastConnectMs.current = Date.now() - connectStartedAt.current;
              connectStartedAt.current = null;
            } else if (state.status === "error" || state.status === "idle") {
              connectStartedAt.current = null;
            }
            if (active) {
              setConnection(state);
              onConnectionChange?.(state);
            }
          },
          onError: (error) => console.warn("Bluetooth door connection error", error),
        });
        unsubscribe = observeBluetoothState(currentManager, (state) => {
          if (!active) return;
          setBluetoothError(null);
          setBluetoothState(state);
          if (!isBluetoothReady(state)) void doorController?.disconnect();
        }, (error) => {
          console.warn("Bluetooth state could not be read", error);
          if (active) setBluetoothError("Bluetooth status could not be read. Restart the app and try again.");
        });
        setController(discoveryController);
        setConnectionController(doorController);
        connectionRef.current = doorController;
        onConnectionChange?.(initialConnection);
      } catch (error) {
        console.warn("Bluetooth initialization failed", error);
        if (active) {
          setBluetoothError("Bluetooth could not be initialized. Restart the app and try again.");
          onConnectionChange?.({
            status: "cleanup-error",
            door: null,
            error: "Bluetooth connection status could not be confirmed. Restart the app and try again.",
          });
        }
      }
    };
    void initialize();

    return () => {
      active = false;
      mounted.current = false;
      connectionRef.current = null;
      unsubscribe?.();
      if (manager) {
        const currentManager = manager;
        const stopped = discoveryController?.dispose() ?? Promise.resolve();
        const disconnected = doorController?.dispose() ?? Promise.resolve();
        managerCleanupPending = true;
        managerCleanup = Promise.all([stopped, disconnected])
          .then(() => currentManager.destroy())
          .finally(() => { managerCleanupPending = false; });
        void managerCleanup.catch((error: unknown) => console.warn("Bluetooth cleanup failed", error));
      }
    };
  }, [authenticatedPost, onConnectionChange]);

  useEffect(() => {
    if (!controller) return;
    if (isFocused && foreground && !bluetoothError && isBluetoothReady(bluetoothState) &&
        (connection.status === "idle" || connection.status === "error")) controller.start();
    else void controller.pause();
    return () => { void controller.pause(); };
  }, [controller, isFocused, foreground, bluetoothState, bluetoothError, connection.status]);

  useEffect(() => {
    if (!isFocused || !foreground || bluetoothError || !isBluetoothReady(bluetoothState)) {
      void connectionController?.disconnect();
    }
  }, [connectionController, isFocused, foreground, bluetoothState, bluetoothError]);

  return {
    bluetoothState,
    bluetoothError,
    discovery,
    connection,
    unlockEnabled,
    unlockBusy,
    unlockState,
    unlockDoor: () => {
      if (!unlockEnabled || !connectionController || !isFocused || !foreground ||
          bluetoothError || !isBluetoothReady(bluetoothState) || unlockInProgress.current) return;
      unlockInProgress.current = true;
      setUnlockBusy(true);
      setUnlockState({ kind: "working", message: "Requesting access and waiting for the device…" });
      lastTiming.current = null;
      const finish = (outcome: UnlockOutcome) => {
        unlockInProgress.current = false;
        if (mounted.current) {
          setUnlockBusy(false);
          setUnlockState({ ...outcome, measurement: lastTiming.current });
        }
      };
      void connectionController.unlock(getSessionSignal(), (outcome) => {
        if (mounted.current) setUnlockState({
          ...outcome,
          message: `${outcome.message} Waiting for the Bluetooth write to finish before another attempt. If it does not finish, stop testing.`,
        });
      }).then(
        finish,
        () => finish({ kind: "unknown", message: "The unlock result is unknown. Check the door before trying again." }),
      );
    },
    connectDoor: (door: DiscoveredDoor) => {
      if (connectionController && isFocused && foreground && !bluetoothError && isBluetoothReady(bluetoothState) &&
          !unlockInProgress.current && (connection.status === "idle" || connection.status === "error")) {
        setUnlockState(null);
        connectStartedAt.current = Date.now();
        lastConnectMs.current = null;
        connectionController.connect(door);
      }
    },
    disconnectDoor: () => { void connectionController?.disconnect(); },
    scanAgain: () => {
      if (controller && isFocused && foreground && !bluetoothError && isBluetoothReady(bluetoothState) &&
          (connection.status === "idle" || connection.status === "error")) {
        controller.start();
      }
    },
  };
}
