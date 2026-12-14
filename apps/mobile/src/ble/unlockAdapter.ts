import { uuid } from "expo-modules-core";
import type { BleManager, Device } from "react-native-ble-plx";
import {
  ACCESS_REQUEST_CHARACTERISTIC_UUID,
  ACCESS_RESPONSE_CHARACTERISTIC_UUID,
  ACCESS_SERVICE_UUID,
} from "./constants";
import { readDeviceStatus, readFreshChallenge } from "./identity";
import { unlockDoor, type UnlockOutcome, type UnlockTiming } from "./unlock";

type Post = (path: string, body: unknown, signal?: AbortSignal) => Promise<Response>;
const READY_TIMEOUT_MS = 5_000;
const RESPONSE_BYTES = JSON.stringify({
  version: 1,
  type: "unlock_result",
  request_id: "00000000-0000-4000-8000-000000000000",
  result: "denied",
  reason: "expired_credential",
}).length;

export function unlockConnectedDoor(
  manager: BleManager,
  device: Device,
  doorBleId: number,
  post: Post,
  signal: AbortSignal,
  onPendingWrite?: (outcome: UnlockOutcome) => void,
  onTiming?: (timing: UnlockTiming) => void,
) {
  // The MTU read before sending (below) is added to the SW-T42 timing so a bench run records it (OQ-7).
  let mtu: number | null = null;
  return unlockDoor(doorBleId, signal, {
    onPendingWrite,
    onTiming: onTiming && ((timing) => onTiming({ ...timing, mtu })),
    readStatus: () => readDeviceStatus(device, doorBleId),
    readChallenge: () => readFreshChallenge(device),
    issue: (id, challenge, requestId, issueSignal) =>
      post("/access/credentials", { doorId: id, deviceChallenge: challenge, requestId }, issueSignal),
    requestId: () => uuid.v4(),
    subscribe: (onValue, onError) => {
      const monitor = device.monitorCharacteristicForService(
        ACCESS_SERVICE_UUID,
        ACCESS_RESPONSE_CHARACTERISTIC_UUID,
        (error, characteristic) => {
          if (error || !characteristic) onError();
          else onValue(characteristic.value);
        },
      );
      return {
        remove: () => monitor.remove(),
        waitUntilReady: async (readySignal) => {
          let stopped = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          let rejectWait: (error: Error) => void = () => undefined;
          const stoppedWaiting = new Promise<never>((_, reject) => {
            rejectWait = reject;
            timer = setTimeout(() => reject(new Error("BLE notification setup timed out")), READY_TIMEOUT_MS);
          });
          const abort = () => rejectWait(new Error("BLE notification setup cancelled"));
          readySignal.addEventListener("abort", abort);
          try {
            if (readySignal.aborted) abort();
            await Promise.race([
              (async () => {
                const devices = await manager.devices([device.id]);
                mtu = typeof devices[0]?.mtu === "number" ? devices[0].mtu : null;
                if (!devices[0] || devices[0].mtu < RESPONSE_BYTES + 3) {
                  throw new Error("BLE MTU cannot hold a response");
                }
                while (!stopped) {
                  const characteristics = await device.characteristicsForService(ACCESS_SERVICE_UUID);
                  if (stopped) return;
                  const response = characteristics.find(
                    (characteristic) => characteristic.uuid.toLowerCase() === ACCESS_RESPONSE_CHARACTERISTIC_UUID,
                  );
                  if (!response?.isNotifiable) throw new Error("BLE response notifications unavailable");
                  if (response.isNotifying) return;
                  await new Promise<void>((resolve) => setTimeout(resolve, 100));
                }
              })(),
              stoppedWaiting,
            ]);
          } finally {
            stopped = true;
            if (timer) clearTimeout(timer);
            readySignal.removeEventListener("abort", abort);
          }
        },
      };
    },
    write: async (payload) => {
      await device.writeCharacteristicWithResponseForService(
        ACCESS_SERVICE_UUID,
        ACCESS_REQUEST_CHARACTERISTIC_UUID,
        btoa(payload),
      );
    },
  });
}
