// SW-T13: POST /api/v1/access/credentials, step 2 of the door-opening flow (contracts/api/openapi.yaml).
// The phone read the door's rotating challenge over BLE and asks for a credential. The backend:
//   1. reads the policy context from PostgreSQL (user, door + active device, grants, outstanding credential);
//   2. asks the CE policy engine (POST /internal/v1/access/check, contracts/api/ce-security-internal.md);
//   3. on GRANTED stores the issuance (one 'issued' row per user, migration 0010) and returns the 80-byte blob;
//   4. records every decision, GRANTED or DENIED, in access_decisions.
// The decision comes only from CE; the backend never grants on its own, and any CE problem is a 503, never a grant.
import { randomUUID } from "node:crypto";
import { forbidden, validationFailed } from "../auth/errors.js";
import { readJson, sendError, sendJson } from "../auth/http.js";
import { requireAuth } from "../auth/middleware.js";
import { createRateLimiter } from "../assistant/assistant.js";
import { ceUnavailable, createCeClient } from "../ce/client.js";
import { inTransaction } from "../lib/db.js";
import { isUuid, rejectUnknown } from "../lib/query.js";

const PATH = "/api/v1/access/credentials";
const CHALLENGE = /^[A-Za-z0-9_-]{22}$/;
const CREDENTIAL_HEX = /^[0-9a-f]{32}$/;
const BLOB = /^[A-Za-z0-9_-]{107}$/;
// A person opens a few doors a minute at most; this only stops a stuck or abusive client.
export const REQUEST_LIMIT = { max: 20, windowMs: 60_000 };

// Text for the app (CredentialDenied.message). CE's `detail` is for logs only and never shown.
const MESSAGES = {
  USER_UNKNOWN: "Your account is not known. Sign in again.",
  USER_INACTIVE: "Your account is disabled. Contact the administrator.",
  USER_REVOKED: "Your access has been revoked. Contact the administrator.",
  DOOR_UNKNOWN: "This door is not available right now.",
  NO_PERMISSION: "You do not have access to this door.",
  OUTSIDE_SCHEDULE: "Your access to this door is not allowed at this time.",
  OUTSTANDING_CREDENTIAL: "A door key was issued a moment ago. Use it or wait a minute.",
  INVALID_REQUEST: "The door signal was not valid. Move closer and try again.",
};

export function validateCredentialRequest(body) {
  const details = [];
  rejectUnknown(body, ["doorId", "deviceChallenge", "clientTimestamp", "rssi"], details);
  // The contract has the door UUID; the bleId the door advertises (u32) is accepted too.
  const doorId = body.doorId;
  const byUuid = typeof doorId === "string" && isUuid(doorId);
  const byBle = Number.isInteger(doorId) && doorId >= 1 && doorId <= 0xffffffff;
  if (!byUuid && !byBle) details.push({ field: "doorId", issue: "must be the door UUID or its bleId" });
  if (typeof body.deviceChallenge !== "string" || !CHALLENGE.test(body.deviceChallenge)) {
    details.push({ field: "deviceChallenge", issue: "must be 22 base64url characters (16 bytes)" });
  }
  if ("clientTimestamp" in body && (typeof body.clientTimestamp !== "string" || Number.isNaN(Date.parse(body.clientTimestamp)))) {
    details.push({ field: "clientTimestamp", issue: "must be an RFC 3339 time" });
  }
  if ("rssi" in body && (!Number.isInteger(body.rssi) || body.rssi < -127 || body.rssi > 20)) {
    details.push({ field: "rssi", issue: "must be an integer dBm between -127 and 20" });
  }
  if (details.length) throw validationFailed(details);
  return { door: byUuid ? { uuid: doorId.toLowerCase() } : { bleId: doorId }, challenge: body.deviceChallenge, rssi: body.rssi ?? null };
}

const iso = (value) => (value == null ? null : new Date(value).toISOString());

// The context CE needs (ce-security-internal.md, "How the backend fills the context").
export async function loadContext(db, userId, door) {
  // Credentials past their 60 s are no longer outstanding; mark them so the one-per-user index frees up.
  await db.query(
    "UPDATE credential_issuances SET credential_status = 'expired' WHERE user_id = $1 AND credential_status = 'issued' AND expires_at <= now()",
    [userId],
  );
  const user = await db.query("SELECT user_id, ble_id, account_status FROM users WHERE user_id = $1", [userId]);
  const doorRow = await db.query(
    `SELECT d.door_id, d.ble_id, d.door_status, dev.device_id, dev.device_status, dev.policy_version
     FROM doors d LEFT JOIN door_devices dev ON dev.door_id = d.door_id AND dev.device_status = 'active'
     WHERE ${door.uuid ? "d.door_id = $1::uuid" : "d.ble_id = $1::bigint"}`,
    [door.uuid ?? door.bleId],
  );
  const d = doorRow.rows[0];
  const grants = d
    ? (await db.query(
        `SELECT grant_id, door_id, access_role, grant_status, valid_from, valid_until, schedule_rule
         FROM access_grants WHERE user_id = $1 AND door_id = $2 ORDER BY created_at`,
        [userId, d.door_id],
      )).rows
    : [];
  const outstanding = await db.query(
    `SELECT credential_id, expires_at FROM credential_issuances
     WHERE user_id = $1 AND credential_status = 'issued' ORDER BY issued_at DESC LIMIT 1`,
    [userId],
  );
  const u = user.rows[0];
  return {
    doorId: d?.door_id ?? null,
    context: {
      user: u ? { user_id: u.user_id, ble_id: Number(u.ble_id), account_status: u.account_status, revoked: false } : null,
      door: d
        ? {
            door_id: d.door_id,
            ble_id: Number(d.ble_id),
            door_status: d.door_status,
            device_id: d.device_id ?? null,
            device_status: d.device_status ?? null,
            policy_version: Number(d.policy_version ?? 0),
          }
        : null,
      grants: grants.map((g) => ({
        grant_id: g.grant_id,
        door_id: g.door_id,
        access_role: g.access_role,
        grant_status: g.grant_status,
        valid_from: iso(g.valid_from),
        valid_until: iso(g.valid_until),
        schedule_rule: g.schedule_rule,
      })),
      outstanding_credential: outstanding.rows[0]
        ? { credential_id: outstanding.rows[0].credential_id, expires_at: iso(outstanding.rows[0].expires_at) }
        : null,
    },
  };
}

const hexToUuid = (h) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;

// A GRANTED reply must carry a well-formed credential for this user and door, or it is not used.
function checkGranted(result, userId, doorId) {
  const c = result.credential;
  const i = result.issuance;
  const ok =
    c && i &&
    typeof c.credential_id === "string" && CREDENTIAL_HEX.test(c.credential_id) &&
    typeof c.blob === "string" && BLOB.test(c.blob) &&
    c.door_id === doorId && i.door_id === doorId && i.user_id === userId &&
    i.credential_id === hexToUuid(c.credential_id) &&
    typeof i.challenge_digest === "string" && /^[0-9a-f]{64}$/.test(i.challenge_digest) &&
    !Number.isNaN(Date.parse(i.issued_at)) && !Number.isNaN(Date.parse(i.expires_at)) &&
    Date.parse(i.expires_at) > Date.parse(i.issued_at);
  return Boolean(ok);
}

const recordDecision = (db, { userId, doorId, decision, reasonCode, credentialId, evaluatedAt, rssi }) =>
  db.query(
    `INSERT INTO access_decisions (decision_id, user_id, door_id, decision, reason_code, credential_id, evaluated_at, client_rssi)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [randomUUID(), userId, doorId, decision, reasonCode, credentialId, evaluatedAt, rssi],
  );

export function createCredentialHandlers({ pool, ce, log = console }) {
  return {
    async request({ auth, body }) {
      const input = validateCredentialRequest(body);
      const userId = auth.user.id;
      const { doorId, context } = await loadContext(pool, userId, input.door);

      let result;
      try {
        result = await ce.checkAccess({
          requestId: randomUUID(),
          userId,
          // An unknown door still goes to CE with door null, so CE gives DOOR_UNKNOWN like every other reason.
          doorId: doorId ?? input.door.uuid ?? String(input.door.bleId),
          deviceChallenge: input.challenge,
          context,
        });
      } catch (error) {
        log.error?.(`[access] checkAccess failed: ${error.message}`);
        throw ceUnavailable();
      }
      const evaluatedAt = Number.isNaN(Date.parse(result?.evaluated_at)) ? new Date().toISOString() : result.evaluated_at;
      const knownDoor = doorId ?? null;
      const knownUser = context.user ? userId : null;

      if (result?.decision === "GRANTED") {
        if (!checkGranted(result, userId, doorId)) {
          log.error?.("[access] CE answered GRANTED without a valid credential for this user and door");
          throw ceUnavailable();
        }
        const { credential: c, issuance: i } = result;
        try {
          await inTransaction(pool, async (client) => {
            await client.query(
              `INSERT INTO credential_issuances (credential_id, user_id, door_id, device_id, challenge_digest, issued_at,
                 expires_at, credential_status, policy_version, key_id)
               VALUES ($1, $2, $3, $4, decode($5, 'hex'), $6, $7, 'issued', $8, $9)`,
              [i.credential_id, i.user_id, i.door_id, i.device_id, i.challenge_digest, i.issued_at, i.expires_at,
                i.policy_version, i.key_id],
            );
            await recordDecision(client, {
              userId, doorId, decision: "granted", reasonCode: "OK", credentialId: i.credential_id, evaluatedAt, rssi: input.rssi,
            });
          });
        } catch (error) {
          // Another request of this user was granted in between (one 'issued' row per user, migration 0010).
          if (error.code !== "23505") throw error;
          await recordDecision(pool, {
            userId, doorId, decision: "denied", reasonCode: "OUTSTANDING_CREDENTIAL", credentialId: null, evaluatedAt, rssi: input.rssi,
          });
          return denied("OUTSTANDING_CREDENTIAL");
        }
        return {
          status: 201,
          body: {
            decision: "GRANTED",
            reasonCode: "OK",
            credential: {
              credentialId: c.credential_id,
              doorId: c.door_id,
              issuedAt: iso(c.issued_at),
              expiresAt: iso(c.expires_at),
              blob: c.blob,
            },
          },
        };
      }

      if (result?.decision === "DENIED" && typeof result.reason_code === "string" && result.reason_code && result.reason_code !== "OK") {
        await recordDecision(pool, {
          userId: knownUser, doorId: knownDoor, decision: "denied", reasonCode: result.reason_code.slice(0, 64),
          credentialId: null, evaluatedAt, rssi: input.rssi,
        });
        return denied(result.reason_code);
      }
      log.error?.("[access] CE answered outside the contract");
      throw ceUnavailable();
    },
  };
}

function denied(reasonCode) {
  return {
    status: 403,
    body: { decision: "DENIED", reasonCode, message: MESSAGES[reasonCode] ?? "Access to this door was refused." },
  };
}

export function createCredentialRoutes({
  pool,
  authService,
  ce = createCeClient(),
  limit = createRateLimiter(REQUEST_LIMIT, "Too many credential requests, try again in a minute"),
  log,
}) {
  const handlers = createCredentialHandlers({ pool, ce, log });
  return async function handleCredentialRoute(request, response) {
    const path = new URL(request.url, "http://localhost").pathname.replace(/\/$/, "");
    if (path !== PATH || request.method !== "POST") return false;
    try {
      const auth = await requireAuth(request, authService);
      // Doors are opened with the phone; a dashboard session cannot ask for a door credential.
      if (auth.claims.client !== "mobile") throw forbidden("Door credentials are issued to the mobile app only");
      limit(auth.user.id);
      const result = await handlers.request({ auth, body: await readJson(request) });
      sendJson(response, result.status, result.body);
    } catch (error) {
      sendError(response, error);
    }
    return true;
  };
}
