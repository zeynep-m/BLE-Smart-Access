import type { BleManager, Device } from "react-native-ble-plx";
import { ACCESS_SERVICE_UUID } from "./constants";

export type DiscoveredDeviceHandler = (device: Device) => boolean;
export type ScanErrorHandler = (error: unknown) => void;

export function startAccessDeviceScan(
  manager: BleManager,
  onDevice: DiscoveredDeviceHandler,
  onError: ScanErrorHandler,
): { started: Promise<void>; stop: () => Promise<void> } {
  const discoveredIds = new Set<string>();
  let active = true;

  const started = manager.startDeviceScan(
    [ACCESS_SERVICE_UUID],
    { allowDuplicates: true },
    (error, device) => {
      if (!active) return;
      if (error) {
        onError(error);
        return;
      }

      if (!device || discoveredIds.has(device.id)) return;

      try {
        if (onDevice(device)) discoveredIds.add(device.id);
      } catch (failure) {
        onError(failure);
      }
    },
  );

  return {
    started,
    stop: async () => {
      active = false;
      await manager.stopDeviceScan();
    },
  };
}
