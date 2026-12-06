import { BleManager, State } from "react-native-ble-plx";

export function isBluetoothReady(state: State): boolean {
  return state === State.PoweredOn;
}

export function observeBluetoothState(
  manager: BleManager,
  listener: (state: State) => void,
  onError: (error: unknown) => void,
): () => void {
  let active = true;
  let receivedChange = false;
  const subscription = manager.onStateChange((state) => {
    receivedChange = true;
    if (active) listener(state);
  }, false);
  void manager.state().then(
    (state) => { if (active && !receivedChange) listener(state); },
    (error: unknown) => { if (active && !receivedChange) onError(error); },
  );
  return () => {
    active = false;
    subscription.remove();
  };
}
