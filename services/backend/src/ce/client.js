// Client for the CE security service internal API (contracts/api/ce-security-internal.md).
// The service is stateless and never touches PostgreSQL: we send it data, it signs or verifies.
import { ApiError } from "../auth/errors.js";

const TIMEOUT_MS = 2000;

export class CeError extends Error {
  constructor(status, body) {
    super(`CE security service answered ${status}`);
    this.status = status;
    this.body = body;
  }
}

export const ceUnavailable = () =>
  new ApiError(503, "SERVICE_UNAVAILABLE", "Security service is unavailable, try again later");

export function createCeClient({
  baseUrl = process.env.CE_SECURITY_URL,
  token = process.env.CE_INTERNAL_TOKEN,
  fetchImpl = globalThis.fetch,
} = {}) {
  async function post(path, payload) {
    if (!baseUrl || !token) throw ceUnavailable();
    let response;
    try {
      response = await fetchImpl(new URL(path, baseUrl), {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-token": token },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw ceUnavailable();
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new CeError(response.status, body);
    return body;
  }

  return {
    // Contract: contracts/api/ce-security-internal.md (CE-T7, credential v1, doors keyed by bleId).
    // -> { ok, ack_up_to, ack_tag, events: [rows with door_ble_id and user_ble_id] };
    //    CeError 401 (BAD_TAG) or 400 (BAD_BODY / BAD_RECORD).
    verifyLogBatch: ({ doorBleId, deviceId, body, tag, receivedAt }) =>
      post("/internal/v1/log-batches/verify", {
        door_ble_id: doorBleId,
        device_id: deviceId,
        body,
        tag,
        received_at: receivedAt,
      }),

    // -> { door_ble_id, version, body, tag }; body goes to the door byte for byte.
    // CE checks the door's request tag (ce-revreq/v1) first: CeError 401 BAD_REQUEST_TAG, nothing signed.
    signRevocationList: ({ doorBleId, version, userBleIds, nonce, config, requestTag }) =>
      post("/internal/v1/revocation-lists/sign", {
        door_ble_id: doorBleId,
        version,
        user_ble_ids: userBleIds,
        nonce,
        ...(config ? { config } : {}),
        request_tag: requestTag,
      }),

    // checkAccess() (CE-T3): -> { decision, reason_code, evaluated_at, credential?, issuance?, detail? }.
    // The decision is in the body; the HTTP status is 200 for GRANTED and DENIED alike.
    checkAccess: ({ requestId, userId, doorId, deviceChallenge, context }) =>
      post("/internal/v1/access/check", {
        request_id: requestId,
        user_id: userId,
        door_id: doorId,
        device_challenge: deviceChallenge,
        context,
      }),

    // -> { door_ble_id, key_id, door_key }; shown once to the installer (POST /doors), never stored.
    doorKey: ({ doorBleId }) => post("/internal/v1/doors/key", { door_ble_id: doorBleId }),
  };
}
