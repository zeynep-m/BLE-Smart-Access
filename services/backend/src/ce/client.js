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
    // -> { ok, ack_up_to, events: [access_events rows] }; CeError 401 (BAD_TAG) or 400 (BAD_BODY / BAD_RECORD).
    verifyLogBatch: ({ doorId, deviceId, body, tag, receivedAt }) =>
      post("/internal/v1/log-batches/verify", {
        door_id: doorId,
        device_id: deviceId,
        body,
        tag,
        received_at: receivedAt,
      }),

    // -> { door_id, version, body, tag }; body goes to the door byte for byte.
    signRevocationList: ({ doorId, version, userIds, nonce }) =>
      post("/internal/v1/revocation-lists/sign", { door_id: doorId, version, user_ids: userIds, nonce }),
  };
}
