import { BleManager, Device } from "react-native-ble-plx";

export const BLE_CONNECTION_TIMEOUT_MS = 5_000;

export async function connectToAccessDevice(
  manager: BleManager,
  deviceId: string,
  onConnected: () => void,
): Promise<Device> {
  const device = await manager.connectToDevice(deviceId, {
    timeout: BLE_CONNECTION_TIMEOUT_MS,
  });
  onConnected();
  return device.discoverAllServicesAndCharacteristics();
}

export async function disconnectAccessDevice(
  manager: BleManager,
  deviceId: string,
): Promise<void> {
  await manager.cancelDeviceConnection(deviceId);
}
