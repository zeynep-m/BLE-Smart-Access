import { useIsFocused } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { BleManager, State, type Device } from "react-native-ble-plx";
import { createDiscoveryController, type DiscoveryState } from "./discovery";
import { BleProtocolError, readAdvertisedDoorBleId } from "./identity";
import { isBluetoothReady, observeBluetoothState } from "./permissions";
import { startAccessDeviceScan } from "./scanner";

type Controller = ReturnType<typeof createDiscoveryController<Device>>;
const initialDiscovery: DiscoveryState = { status: "idle", doors: [], error: null };
let managerCleanup = Promise.resolve();

export function useDoorDiscovery() {
  const isFocused = useIsFocused();
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [bluetoothState, setBluetoothState] = useState<State>(State.Unknown);
  const [bluetoothError, setBluetoothError] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<DiscoveryState>(initialDiscovery);
  const [controller, setController] = useState<Controller | null>(null);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => setForeground(state === "active"));
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    let active = true;
    let manager: BleManager | null = null;
    let discoveryController: Controller | null = null;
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
        unsubscribe = observeBluetoothState(currentManager, (state) => {
          if (!active) return;
          setBluetoothError(null);
          setBluetoothState(state);
        }, (error) => {
          console.warn("Bluetooth state could not be read", error);
          if (active) setBluetoothError("Bluetooth status could not be read. Restart the app and try again.");
        });
        setController(discoveryController);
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
        managerCleanup = stopped.then(() => currentManager.destroy());
        void managerCleanup.catch((error: unknown) => console.warn("Bluetooth cleanup failed", error));
      }
    };
  }, []);

  useEffect(() => {
    if (!controller) return;
    if (isFocused && foreground && !bluetoothError && isBluetoothReady(bluetoothState)) controller.start();
    else controller.pause();
    return () => controller.pause();
  }, [controller, isFocused, foreground, bluetoothState, bluetoothError]);

  return {
    bluetoothState,
    bluetoothError,
    discovery,
    scanAgain: () => {
      if (controller && isFocused && foreground && !bluetoothError && isBluetoothReady(bluetoothState)) {
        controller.start();
      }
    },
  };
}
