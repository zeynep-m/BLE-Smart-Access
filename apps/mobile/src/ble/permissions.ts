import { BleManager, State } from "react-native-ble-plx";

export function isBluetoothReady(state: State): boolean {
  return state === State.PoweredOn;
}

export function observeBluetoothState(
  manager: BleManager,
  listener: (state: State) => void,
): () => void {
  const subscription = manager.onStateChange(listener, true);
  return () => subscription.remove();
}
