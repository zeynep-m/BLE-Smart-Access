import { Device } from "react-native-ble-plx";
import {
  ACCESS_SERVICE_UUID,
  CHALLENGE_CHARACTERISTIC_UUID,
  DEVICE_STATUS_CHARACTERISTIC_UUID,
} from "./constants";

const BASE64URL_CHALLENGE = /^[A-Za-z0-9_-]{22}$/;
const MAX_U32 = 0xffffffff;

export type DeviceStatus = {
  version: 1;
  type: "device_status";
  device_ref: number;
  state: "ready" | "busy" | "error";
};

export type DeviceChallenge = {
  version: 1;
  type: "challenge";
  challenge: string;
};

export class BleProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BleProtocolError";
  }
}

function decodePayload(value: string | null): unknown {
  if (!value) {
    throw new BleProtocolError("BLE characteristic returned no payload");
  }

  try {
    const binary = atob(value);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new BleProtocolError("BLE characteristic returned invalid JSON");
  }
}

function readStatusPayload(payload: unknown): DeviceStatus {
  if (
    typeof payload !== "object" ||
    payload === null ||
    (payload as Record<string, unknown>).version !== 1 ||
    (payload as Record<string, unknown>).type !== "device_status"
  ) {
    throw new BleProtocolError("BLE device status has an unsupported format");
  }

  const status = payload as Record<string, unknown>;
  if (
    !Number.isInteger(status.device_ref) ||
    (status.device_ref as number) < 1 ||
    (status.device_ref as number) > MAX_U32 ||
    !["ready", "busy", "error"].includes(status.state as string)
  ) {
    throw new BleProtocolError("BLE device status contains invalid identifiers");
  }

  return payload as DeviceStatus;
}

function readChallengePayload(payload: unknown): DeviceChallenge {
  if (
    typeof payload !== "object" ||
    payload === null ||
    (payload as Record<string, unknown>).version !== 1 ||
    (payload as Record<string, unknown>).type !== "challenge" ||
    typeof (payload as Record<string, unknown>).challenge !== "string" ||
    !BASE64URL_CHALLENGE.test((payload as Record<string, unknown>).challenge as string)
  ) {
    throw new BleProtocolError("BLE challenge has an unsupported format");
  }

  return payload as DeviceChallenge;
}

export async function readDeviceStatus(device: Device): Promise<DeviceStatus> {
  const characteristic = await device.readCharacteristicForService(
    ACCESS_SERVICE_UUID,
    DEVICE_STATUS_CHARACTERISTIC_UUID,
  );
  return readStatusPayload(decodePayload(characteristic.value));
}

export async function readFreshChallenge(device: Device): Promise<DeviceChallenge> {
  const characteristic = await device.readCharacteristicForService(
    ACCESS_SERVICE_UUID,
    CHALLENGE_CHARACTERISTIC_UUID,
  );
  return readChallengePayload(decodePayload(characteristic.value));
}
