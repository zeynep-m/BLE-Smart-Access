import { useIsFocused } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { BleManager, State, type Device } from "react-native-ble-plx";
import { connectToAccessDevice, disconnectAccessDevice } from "./connection";
import { createDiscoveryController, type DiscoveredDoor, type DiscoveryState } from "./discovery";
import { createDoorConnectionController, type DoorConnectionState } from "./doorConnection";
import { BleProtocolError, readAdvertisedDoorBleId, readDeviceStatus, readFreshChallenge } from "./identity";
import { isBluetoothReady, observeBluetoothState } from "./permissions";
import { startAccessDeviceScan } from "./scanner";

type Controller = ReturnType<typeof createDiscoveryController<Device>>;
type ConnectionController = ReturnType<typeof createDoorConnectionController<Device>>;
const initialDiscovery: DiscoveryState = { status: "idle", doors: [], error: null };
const initialConnection: DoorConnectionState = { status: "idle", door: null, error: null };
let managerCleanup = Promise.resolve();

export function useDoorDiscovery() {
  const isFocused = useIsFocused();
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [bluetoothState, setBluetoothState] = useState<State>(State.Unknown);
  const [bluetoothError, setBluetoothError] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<DiscoveryState>(initialDiscovery);
  const [controller, setController] = useState<Controller | null>(null);
  const [connection, setConnection] = useState<DoorConnectionState>(initialConnection);
  const [connectionController, setConnectionController] = useState<ConnectionController | null>(null);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => setForeground(state === "active"));
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    let active = true;
    let manager: BleManager | null = null;
    let discoveryController: Controller | null = null;
    let doorController: ConnectionController | null = null;
    let unsubscribe: (() => void) | null = null;

    const initialize = async () => {
      try {
        await managerCleanup;
        if (!active) return;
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
          onChange: (state) => { if (active) setConnection(state); },
          onError: (error) => console.warn("Bluetooth door connection error", error),
        });
        unsubscribe = observeBluetoothState(currentManager, (state) => {
          if (!active) return;
          setBluetoothError(null);
          setBluetoothState(state);
        }, (error) => {
          console.warn("Bluetooth state could not be read", error);
          if (active) setBluetoothError("Bluetooth status could not be read. Restart the app and try again.");
        });
        setController(discoveryController);
        setConnectionController(doorController);
      } catch (error) {
        console.warn("Bluetooth initialization failed", error);
        if (active) setBluetoothError("Bluetooth could not be initialized. Restart the app and try again.");
      }
    };
    void initialize();

    return () => {
      active = false;
      unsubscribe?.();
      if (manager) {
        const currentManager = manager;
        const stopped = discoveryController?.dispose() ?? Promise.resolve();
        const disconnected = doorController?.dispose() ?? Promise.resolve();
        managerCleanup = Promise.all([stopped, disconnected]).then(() => currentManager.destroy());
        void managerCleanup.catch((error: unknown) => console.warn("Bluetooth cleanup failed", error));
      }
    };
  }, []);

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
    connectDoor: (door: DiscoveredDoor) => {
      if (connectionController && isFocused && foreground && !bluetoothError && isBluetoothReady(bluetoothState)) {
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
