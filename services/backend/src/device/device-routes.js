// Door (ESP32-C3) endpoints, SW-T35 + CE-T13 (contracts/offline-sync, CE-T7 credential v1):
//   POST /api/v1/doors/{bleDoorId}/logs          door uploads its queued access records (signed batch)
//   GET  /api/v1/doors/{bleDoorId}/revocations   door pulls its signed revocation list (?nonce=<32 hex>)
// The door has no JWT. Both requests carry X-CE-Tag made with the door key, which only the CE security
// service can check: ce-logbatch/v1 over the batch, ce-revreq/v1 over "<bleId>\n<nonce>" for the fetch.
// Both answers are signed for the door too: the list (ce-revlist/v1) and the log ack (ce-logack/v1).
// {bleDoorId} is doors.ble_id (what the door knows and signs); the door UUID is accepted as well.
import { ApiError, notFound, validationFailed } from "../auth/errors.js";
import { sendError, sendJson } from "../auth/http.js";
import { CeError, ceUnavailable, createCeClient } from "../ce/client.js";
import { inTransaction } from "../lib/db.js";
import { isUuid } from "../lib/query.js";

const MAX_BATCH_BYTES = 64 * 1024;
const MAX_REVOKED_USERS = 256; // limit of the door's list (contracts/offline-sync); more is a 503, never a cut
// A credential works for at most 60 s (its challenge rotates out) and revoked users get no new ones, so the list
// only has to cover the last minutes. 10 min = the door's max_sync_age (review of PR #38, CE: stiagan).
const REVOCATION_WINDOW = "10 minutes";
// How long a credential issued just before a revoke can still open the door: the door keeps 3 challenges of
// 20 s (CE CHALLENGE_RING_SIZE x CHALLENGE_PERIOD_MS = 60 s), plus 30 s margin. Within this time a user stays
// on the list even after a re-grant, and an overflow may never leave anyone out (second review of PR #38).
const LIVE_CREDENTIAL_WINDOW = "90 seconds";
const TAG = /^[0-9a-f]{64}$/;
const NONCE = /^[0-9a-f]{32}$/;
const ROUTE = /^\/api\/v1\/doors\/([^/]+)\/(logs|revocations)\/?$/;
// Every revocation request costs a CE call, so it is rate limited per door even though it is signed.
// A door pulls about once a minute; 30 per minute leaves room for retries.
export const REVOCATION_LIMIT = { max: 30, windowMs: 60_000 };

export function createDoorRateLimiter({ max, windowMs }, now = () => Date.now()) {
  const hits = new Map();
  return function check(doorId) {
    const at = now();
    const recent = (hits.get(doorId) ?? []).filter((t) => at - t < windowMs);
    if (recent.length >= max) {
      const retryAfter = Math.ceil((recent[0] + windowMs - at) / 1000);
      hits.set(doorId, recent);
      throw new ApiError(429, "RATE_LIMITED", "Too many revocation list requests for this door", {
        headers: { "retry-after": String(Math.max(retryAfter, 1)) },
      });
    }
    recent.push(at);
    hits.set(doorId, recent);
    if (hits.size > 10_000) hits.delete(hits.keys().next().value); // bound memory
  };
}

const badTag = () => new ApiError(401, "UNAUTHORIZED", "Batch signature is missing or invalid");
const badRequestTag = () => new ApiError(401, "UNAUTHORIZED", "Request signature is missing or invalid");

async function readRaw(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BATCH_BYTES) throw new ApiError(413, "VALIDATION_FAILED", "Batch is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// A door is served only while it has an active device. A revoked device gets 404, like an unknown door.
async function findActiveDevice(db, doorRef) {
  const byUuid = isUuid(doorRef);
  if (!byUuid && !/^[0-9]{1,15}$/.test(doorRef)) throw notFound("Door not found");
  const { rows } = await db.query(
    `SELECT d.door_id, (to_jsonb(d) ->> 'ble_id')::bigint AS ble_id, dev.device_id, dev.policy_version,
            to_jsonb(d) ->> 'offline_mode' AS offline_mode, (to_jsonb(d) ->> 'rssi_threshold')::int AS rssi_threshold
     FROM doors d JOIN door_devices dev ON dev.door_id = d.door_id AND dev.device_status = 'active'
     WHERE ${byUuid ? "d.door_id = $1::uuid" : "(to_jsonb(d) ->> 'ble_id') = $1"}`,
    [doorRef],
  );
  if (!rows[0]?.ble_id) throw notFound("Door not found");
  return { ...rows[0], ble_id: Number(rows[0].ble_id) };
}

// Door config inside the signed list (contracts/offline-sync); only what the door table has.
function doorConfig(device) {
  const config = {};
  if (device.offline_mode === "enabled" || device.offline_mode === "disabled") config.offlineMode = device.offline_mode;
  if (Number.isInteger(device.rssi_threshold)) config.rssiThreshold = device.rssi_threshold;
  return Object.keys(config).length ? config : undefined;
}

function mapCeError(error, unauthorized = badTag) {
  if (!(error instanceof CeError)) return error;
  if (error.status === 401) return unauthorized();
  if (error.status === 400 || error.status === 422) {
    return validationFailed([{ field: "body", issue: error.body?.error ?? "batch rejected by the security service" }]);
  }
  return ceUnavailable();
}

// The door may report RSSI with decimals (the simulator does); the column is SMALLINT.
const toDbm = (value) => (typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null);

const EVENT_COLUMNS = [
  "event_id", "door_id", "device_id", "device_sequence", "user_id", "credential_ref", "decision", "reason_code",
  "occurred_at_device", "time_source", "rssi_dbm", "offline_review_required", "device_boot_id",
];

export function createDeviceHandlers({ pool, ce, limitRevocations = createDoorRateLimiter(REVOCATION_LIMIT) }) {
  return {
    async uploadLogs({ doorRef, request }) {
      const tag = request.headers["x-ce-tag"];
      const body = await readRaw(request);
      const device = await findActiveDevice(pool, doorRef);
      if (typeof tag !== "string" || !TAG.test(tag)) throw badTag();
      const receivedAt = new Date().toISOString();
      const verified = await ce
        .verifyLogBatch({ doorBleId: device.ble_id, deviceId: device.device_id, body, tag, receivedAt })
        .catch((error) => {
          throw mapCeError(error);
        });
      // Without a valid ack tag the door keeps its records (OQ-13), so a reply without one is a CE fault.
      if (typeof verified?.ack_tag !== "string" || !TAG.test(verified.ack_tag)) throw ceUnavailable();
      const ceEvents = verified.events ?? [];
      for (const event of ceEvents) {
        // The CE service builds the rows; make sure they belong to this door before storing them.
        if (event.door_ble_id !== device.ble_id || event.device_id !== device.device_id) {
          throw new Error("CE returned an event for another door");
        }
      }
      // CE knows users by bleId only; map them to users.user_id. An unknown bleId is stored without a user.
      const userBleIds = [...new Set(ceEvents.map((e) => e.user_ble_id).filter((id) => id != null))];
      const userIdByBle = new Map();
      if (userBleIds.length) {
        const { rows } = await pool.query(
          "SELECT ble_id, user_id FROM users WHERE ble_id = ANY($1::bigint[])",
          [userBleIds],
        );
        for (const row of rows) userIdByBle.set(Number(row.ble_id), row.user_id);
      }
      const events = ceEvents.map((e) => ({
        ...e,
        door_id: device.door_id,
        user_id: e.user_ble_id == null ? null : userIdByBle.get(Number(e.user_ble_id)) ?? null,
      }));

      const accepted = await inTransaction(pool, async (client) => {
        let inserted = 0;
        for (const event of events) {
          const { rows } = await client.query(
            `INSERT INTO access_events (${EVENT_COLUMNS.join(", ")}, received_at_server)
             VALUES (${EVENT_COLUMNS.map((_, i) => `$${i + 1}`).join(", ")}, $${EVENT_COLUMNS.length + 1})
             ON CONFLICT DO NOTHING RETURNING event_id`,
            [...EVENT_COLUMNS.map((c) => (c === "rssi_dbm" ? toDbm(event[c]) : event[c] ?? null)), receivedAt],
          );
          if (!rows[0]) continue;
          inserted += 1;
          // A granted event tells us the door used the credential (ce-schema-requests: 'consumed').
          if (event.decision === "granted" && event.credential_ref) {
            await client.query(
              `UPDATE credential_issuances SET credential_status = 'consumed', consumed_at = $2
               WHERE credential_id = $1 AND credential_status IN ('issued', 'expired')`,
              [event.credential_ref, event.occurred_at_device],
            );
          }
        }
        await client.query(
          `UPDATE door_devices SET last_sync_at = $2, last_event_sequence = GREATEST(last_event_sequence, $3)
           WHERE device_id = $1`,
          [device.device_id, receivedAt, verified.ack_up_to ?? 0],
        );
        return inserted;
      });

      // LogBatchAck, signed for the door by CE (ack_tag, label ce-logack/v1). Sent only after the rows are stored.
      return {
        body: { accepted, duplicates: events.length - accepted, ackUpTo: verified.ack_up_to ?? 0 },
        headers: { "x-ce-tag": verified.ack_tag },
      };
    },

    async revocations({ doorRef, query, request }) {
      const nonce = query.get("nonce");
      if (typeof nonce !== "string" || !NONCE.test(nonce)) {
        throw validationFailed([{ field: "nonce", issue: "must be 32 lower-case hex characters" }]);
      }
      const requestTag = request.headers["x-ce-tag"];
      const device = await findActiveDevice(pool, doorRef);
      if (typeof requestTag !== "string" || !TAG.test(requestTag)) throw badRequestTag();
      limitRevocations(device.door_id);
      // Users with a grant on this door who were disabled, or whose grant here was revoked, in the window.
      // A user who is active again with a grant that is valid now on this door (re-grant) is left out, but only
      // once every credential issued before the revoke has expired (LIVE_CREDENTIAL_WINDOW): until then a
      // credential from the old grant could still open the door, e.g. outside a more restrictive new schedule.
      // `live` = changed so recently that such a credential may still work.
      // Review of PR #36: a grant narrowed in place (PATCH, access_grants.restricted_at) lists its user for the
      // same LIVE_CREDENTIAL_WINDOW, so a credential issued under the old rules is refused once the door syncs.
      const { rows } = await pool.query(
        `SELECT ble_id, changed_at > now() - $3::interval AS live FROM (
           SELECT u.ble_id, u.user_id, u.account_status,
                  max(GREATEST(
                    CASE WHEN u.account_status <> 'active' THEN u.updated_at END,
                    CASE WHEN g.grant_status = 'revoked' THEN g.revoked_at END,
                    CASE WHEN g.grant_status = 'active' AND g.restricted_at > now() - $3::interval
                         THEN g.restricted_at END)) AS changed_at
           FROM access_grants g JOIN users u ON u.user_id = g.user_id
           WHERE g.door_id = $1
             AND ((u.account_status <> 'active' AND u.updated_at > now() - $2::interval)
               OR (g.grant_status = 'revoked' AND g.revoked_at > now() - $2::interval)
               OR (g.grant_status = 'active' AND g.restricted_at > now() - $3::interval))
           GROUP BY 1, 2, 3
         ) recent
         WHERE ble_id IS NOT NULL
           AND NOT (account_status = 'active' AND changed_at <= now() - $3::interval AND EXISTS (
             SELECT 1 FROM access_grants a
             WHERE a.user_id = recent.user_id AND a.door_id = $1 AND a.grant_status = 'active'
               AND a.valid_from <= now() AND (a.valid_until IS NULL OR a.valid_until > now())))
         ORDER BY changed_at DESC LIMIT ${MAX_REVOKED_USERS + 1}`,
        [device.door_id, REVOCATION_WINDOW, LIVE_CREDENTIAL_WINDOW],
      );
      // More than 256: the newest 256 are signed if every user left out changed before LIVE_CREDENTIAL_WINDOW,
      // because no credential of theirs can still open the door (rows are newest first, so it is enough to look
      // at the first one left out). Otherwise nothing is signed: leaving out a user whose credential may still
      // work would let it in. The door then keeps its old list; see contracts/offline-sync for what it does.
      if (rows.length > MAX_REVOKED_USERS && rows[MAX_REVOKED_USERS].live) {
        console.error(`revocation list for door ${device.ble_id} has more than ${MAX_REVOKED_USERS} users; not signed`);
        throw new ApiError(503, "REVOCATION_LIST_TOO_LARGE",
          `More than ${MAX_REVOKED_USERS} users were revoked on this door in the last ${LIVE_CREDENTIAL_WINDOW}; retry later`);
      }
      rows.length = Math.min(rows.length, MAX_REVOKED_USERS);
      const userBleIds = rows.map((r) => Number(r.ble_id)).sort((a, b) => a - b);
      const signed = await ce
        .signRevocationList({
          doorBleId: device.ble_id,
          version: Number(device.policy_version),
          userBleIds,
          nonce,
          config: doorConfig(device),
          requestTag,
        })
        .catch((error) => {
          throw mapCeError(error, badRequestTag);
        });
      await pool.query("UPDATE door_devices SET last_sync_at = now() WHERE device_id = $1", [device.device_id]);
      return { raw: signed.body, headers: { "x-ce-tag": signed.tag } };
    },
  };
}

export function createDeviceRoutes({ pool, ce = createCeClient(), limitRevocations }) {
  const handlers = createDeviceHandlers({ pool, ce, limitRevocations });
  return async function handleDeviceRoute(request, response) {
    const url = new URL(request.url, "http://localhost");
    const match = ROUTE.exec(url.pathname);
    if (!match) return false;
    const [, doorRef, kind] = match;
    const handler = { "POST logs": handlers.uploadLogs, "GET revocations": handlers.revocations }[
      `${request.method} ${kind}`
    ];
    if (!handler) return false;
    try {
      let ref;
      try {
        ref = decodeURIComponent(doorRef);
      } catch {
        throw notFound("Door not found");
      }
      const result = await handler({ doorRef: ref, request, query: url.searchParams });
      if (result.raw !== undefined) {
        // The tag covers these exact bytes, so they are sent unchanged.
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", ...result.headers });
        response.end(result.raw);
      } else {
        sendJson(response, 200, result.body, result.headers);
      }
    } catch (error) {
      sendError(response, error);
    }
    return true;
  };
}
