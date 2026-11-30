import { Device } from "react-native-ble-plx";
import {
  ACCESS_SERVICE_UUID,
  CHALLENGE_CHARACTERISTIC_UUID,
  DEVICE_STATUS_CHARACTERISTIC_UUID,
} from "./constants";

const BASE64URL_CHALLENGE = /^[A-Za-z0-9_-]{22}$/;
const MAX_U32 = 0xffffffff;
const MANUFACTURER_COMPANY_ID = [0xff, 0xff];

export type DeviceStatus = {
  version: 1;
  type: "device_status";
  device_ref: number;
  door_ble_id: number;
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
    const utf8 = Array.from(bytes, (byte) =>
      `%${byte.toString(16).padStart(2, "0")}`,
    ).join("");
    return JSON.parse(decodeURIComponent(utf8));
  } catch {
    throw new BleProtocolError("BLE characteristic returned invalid JSON");
  }
}

export function readAdvertisedDoorBleId(device: Device): number {
  if (!device.manufacturerData) {
    throw new BleProtocolError("BLE advertisement has no manufacturer data");
  }

  let bytes: Uint8Array;
  try {
    const binary = atob(device.manufacturerData);
    bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    throw new BleProtocolError("BLE advertisement has invalid manufacturer data");
  }

  if (
    bytes.length !== 6 ||
    bytes[0] !== MANUFACTURER_COMPANY_ID[0] ||
    bytes[1] !== MANUFACTURER_COMPANY_ID[1]
  ) {
    throw new BleProtocolError("BLE advertisement has unsupported manufacturer data");
  }

  const doorBleId =
    bytes[2] * 0x1000000 +
    bytes[3] * 0x10000 +
    bytes[4] * 0x100 +
    bytes[5];
  if (doorBleId < 1 || doorBleId > MAX_U32) {
    throw new BleProtocolError("BLE advertisement contains an invalid door identifier");
  }

  return doorBleId;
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
    !Number.isInteger(status.door_ble_id) ||
    (status.door_ble_id as number) < 1 ||
    (status.door_ble_id as number) > MAX_U32 ||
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

export async function readDeviceStatus(
  device: Device,
  advertisedDoorBleId: number,
): Promise<DeviceStatus> {
  if (
    !Number.isInteger(advertisedDoorBleId) ||
    advertisedDoorBleId < 1 ||
    advertisedDoorBleId > MAX_U32
  ) {
    throw new BleProtocolError("Advertised door identifier is invalid");
  }

  const characteristic = await device.readCharacteristicForService(
    ACCESS_SERVICE_UUID,
    DEVICE_STATUS_CHARACTERISTIC_UUID,
  );
  const status = readStatusPayload(decodePayload(characteristic.value));
  if (status.door_ble_id !== advertisedDoorBleId) {
    throw new BleProtocolError(
      "BLE device status does not match the advertised door identifier",
    );
  }
  return status;
}

export async function readFreshChallenge(device: Device): Promise<DeviceChallenge> {
  const characteristic = await device.readCharacteristicForService(
    ACCESS_SERVICE_UUID,
    CHALLENGE_CHARACTERISTIC_UUID,
  );
  return readChallengePayload(decodePayload(characteristic.value));
}
