import { BleError, BleManager, Device } from "react-native-ble-plx";
import { ACCESS_SERVICE_UUID } from "./constants";

export type DiscoveredDeviceHandler = (device: Device) => void;
export type ScanErrorHandler = (error: BleError) => void;

export function startAccessDeviceScan(
  manager: BleManager,
  onDevice: DiscoveredDeviceHandler,
  onError: ScanErrorHandler,
): () => void {
  const discoveredIds = new Set<string>();

  manager.startDeviceScan(
    [ACCESS_SERVICE_UUID],
    { allowDuplicates: false },
    (error, device) => {
      if (error) {
        onError(error);
        return;
      }

      if (!device || discoveredIds.has(device.id)) {
        return;
      }

      discoveredIds.add(device.id);
      onDevice(device);
    },
  );

  return () => {
    manager.stopDeviceScan();
  };
}
