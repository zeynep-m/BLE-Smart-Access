// SW-T13: POST /api/v1/access/credentials, step 2 of the door-opening flow (contracts/api/openapi.yaml).
// The phone read the door's rotating challenge over BLE and asks for a credential. The backend:
//   1. reads the policy context from PostgreSQL (user, door + active device, grants, outstanding credential);
//   2. asks the CE policy engine (POST /internal/v1/access/check, contracts/api/ce-security-internal.md);
//   3. on GRANTED stores the issuance (one 'issued' row per user, migration 0010) and returns the 80-byte blob;
//   4. records every decision, GRANTED or DENIED, in access_decisions.
// The decision comes only from CE; the backend never grants on its own, and any CE problem is a 503, never a grant.
// Review of PR #61: the context is read before CE decides, so step 3 locks the user, the matched grant, the door
// and its device and checks they are unchanged; if an admin revoked something meanwhile, the whole request runs
// again with the new context (CE then denies). Every GRANTED reply is checked field by field before it is used.
import { createHash, randomUUID } from "node:crypto";
import { forbidden, validationFailed } from "../auth/errors.js";
import { readJson, sendError, sendJson } from "../auth/http.js";
import { requireAuth } from "../auth/middleware.js";
import { createRateLimiter } from "../assistant/assistant.js";
import { ceUnavailable, createCeClient } from "../ce/client.js";
import { inTransaction } from "../lib/db.js";
import { isTimestamp, isUuid, rejectUnknown } from "../lib/query.js";

const PATH = "/api/v1/access/credentials";
const CHALLENGE = /^[A-Za-z0-9_-]{22}$/;
const CREDENTIAL_HEX = /^[0-9a-f]{32}$/;
const BLOB = /^[A-Za-z0-9_-]{107}$/;
const KEY_ID = /^[\x21-\x7e]{1,64}$/;
const MAX_TTL_MS = 120_000; // CE issues 60 s credentials; anything longer is not what the door expects
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
// CE wants a UUID in door_id. A bleId that matches no door is sent as the nil UUID with context.door = null,
// so CE answers DOOR_UNKNOWN (review of PR #61) instead of INVALID_REQUEST.
export const UNKNOWN_DOOR_ID = "00000000-0000-0000-0000-000000000000";
// SW-T40: a retry that carries the same requestId gets the credential it was already given (the first response was
// lost: network drop, timeout) instead of OUTSTANDING_CREDENTIAL for the rest of the minute. Kept in memory only,
// one entry per user, until the credential expires; a backend restart just means the normal 403 again.
const REPLAY_PRUNE_AT = 1_000;
// Attempts when the policy changes between CE's decision and storing the issuance.
const MAX_ATTEMPTS = 3;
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
  rejectUnknown(body, ["doorId", "deviceChallenge", "clientTimestamp", "rssi", "requestId"], details);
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
  if ("requestId" in body && (typeof body.requestId !== "string" || !isUuid(body.requestId))) {
    details.push({ field: "requestId", issue: "must be a UUID" });
  }
  if (details.length) throw validationFailed(details);
  const input = { door: byUuid ? { uuid: doorId.toLowerCase() } : { bleId: doorId }, challenge: body.deviceChallenge, rssi: body.rssi ?? null };
  if ("requestId" in body) input.requestId = body.requestId.toLowerCase();
  return input;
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

// A GRANTED reply is used only if every field matches the request and the context CE was given (review of #61).
// Returns null when it is fine, otherwise what is wrong (for the log; the app gets 503).
export function grantedProblem(result, { userId, doorId, challenge, context, now = Date.now() }) {
  const c = result?.credential;
  const i = result?.issuance;
  if (!c || typeof c !== "object" || !i || typeof i !== "object") return "credential or issuance missing";
  if (typeof c.credential_id !== "string" || !CREDENTIAL_HEX.test(c.credential_id)) return "credential_id";
  if (typeof c.blob !== "string" || !BLOB.test(c.blob)) return "blob format";
  if (c.door_id !== doorId || i.door_id !== doorId) return "door";
  if (i.user_id !== userId) return "user";
  if (i.device_id !== context.door?.device_id) return "device";
  if (i.policy_version !== context.door?.policy_version) return "policy_version";
  if (i.credential_id !== hexToUuid(c.credential_id)) return "issuance.credential_id";
  if (typeof i.key_id !== "string" || !KEY_ID.test(i.key_id)) return "key_id";
  if (!context.grants.some((g) => g.grant_id === result.matched_grant_id)) return "matched_grant_id";
  const challengeBytes = Buffer.from(challenge, "base64url");
  if (i.challenge_digest !== createHash("sha256").update(challengeBytes).digest("hex")) return "challenge_digest";
  // Times: RFC 3339 with offset, the same in both objects, a short lifetime, close to our clock.
  for (const t of [c.issued_at, c.expires_at, i.issued_at, i.expires_at]) if (!isTimestamp(t)) return "timestamp format";
  const issued = Date.parse(i.issued_at);
  const expires = Date.parse(i.expires_at);
  if (Date.parse(c.issued_at) !== issued || Date.parse(c.expires_at) !== expires) return "credential and issuance times differ";
  if (!(expires > issued && expires - issued <= MAX_TTL_MS)) return "lifetime";
  if (Math.abs(issued - now) > MAX_CLOCK_SKEW_MS) return "issued_at far from now";
  // Second review of #61: a credential that has already expired is never stored or sent.
  if (expires <= now) return "already expired";
  // The 80-byte credential itself (contracts/credentials): what the door will check must be this request.
  const raw = Buffer.from(c.blob, "base64url");
  if (raw.length !== 80 || raw[0] !== 1 || raw[1] !== 0) return "blob version";
  if (raw.readUInt32BE(2) !== context.user?.ble_id) return "blob user bleId";
  if (raw.readUInt32BE(6) !== context.door?.ble_id) return "blob door bleId";
  if (!raw.subarray(10, 26).equals(challengeBytes)) return "blob challenge";
  if (raw.subarray(26, 42).toString("hex") !== c.credential_id) return "blob nonce";
  // Second review of #61: the blob's issuedAt and TTL must say exactly what the returned times say (CE writes
  // issuedAt = whole seconds of issued_at and expires_at = issued_at + TTL), so the door and the app agree.
  if (raw.readUInt32BE(42) !== Math.floor(issued / 1000)) return "blob issuedAt";
  const ttl = raw.readUInt16BE(46);
  if (ttl < 1 || ttl * 1000 > MAX_TTL_MS) return "blob ttl";
  if (ttl * 1000 !== expires - issued) return "blob ttl differs from expires_at - issued_at";
  return null;
}

// Inside the issuance transaction: lock what an admin change would touch (same order as revoke, user deactivation
// and door updates: user, grant, door, device) and check it is what CE decided on. If a revoke is running, this
// waits for it and then sees the change; if it starts later, it waits for this issuance and its policy_version
// bump puts the user on the door's next revocation list.
async function policyUnchanged(client, { userId, doorId, context, matchedGrantId }) {
  const user = await client.query("SELECT account_status FROM users WHERE user_id = $1 FOR SHARE", [userId]);
  if (user.rows[0]?.account_status !== context.user.account_status) return false;
  const sent = context.grants.find((g) => g.grant_id === matchedGrantId);
  const grant = await client.query(
    `SELECT grant_status, valid_from, valid_until, schedule_rule FROM access_grants
     WHERE grant_id = $1 AND user_id = $2 AND door_id = $3 FOR SHARE`,
    [matchedGrantId, userId, doorId],
  );
  const g = grant.rows[0];
  if (!g || g.grant_status !== "active" || g.grant_status !== sent.grant_status || iso(g.valid_from) !== sent.valid_from ||
      iso(g.valid_until) !== sent.valid_until || JSON.stringify(g.schedule_rule) !== JSON.stringify(sent.schedule_rule)) {
    return false;
  }
  const door = await client.query("SELECT door_status FROM doors WHERE door_id = $1 FOR SHARE", [doorId]);
  if (door.rows[0]?.door_status !== context.door.door_status) return false;
  const device = await client.query(
    "SELECT device_status, policy_version FROM door_devices WHERE device_id = $1 FOR SHARE",
    [context.door.device_id],
  );
  const d = device.rows[0];
  return d?.device_status === "active" && Number(d.policy_version) === context.door.policy_version;
}

const recordDecision = (db, { userId, doorId, decision, reasonCode, credentialId, evaluatedAt, rssi }) =>
  db.query(
    `INSERT INTO access_decisions (decision_id, user_id, door_id, decision, reason_code, credential_id, evaluated_at, client_rssi)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [randomUUID(), userId, doorId, decision, reasonCode, credentialId, evaluatedAt, rssi],
  );

export function createCredentialHandlers({ pool, ce, log = console, now = Date.now }) {
  // userId -> the last credential issued with a requestId (SW-T40). inFlight: "<userId>:<requestId>" -> promise, so a
  // retry that arrives while the first request is still being decided waits for it instead of asking CE again.
  const issuedByRequest = new Map();
  const inFlight = new Map();

  return {
    async request({ auth, body }) {
      const input = validateCredentialRequest(body);
      const userId = auth.user.id;
      if (!input.requestId) return decide(input, userId);
      const key = `${userId}:${input.requestId}`;
      const running = inFlight.get(key);
      if (running) return running;
      const work = (async () => (await replay(input, userId)) ?? remember(input, userId, await decide(input, userId)))();
      inFlight.set(key, work);
      try {
        return await work;
      } finally {
        inFlight.delete(key);
      }
    },
  };

  async function decide(input, userId) {
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await attemptOnce(input, userId);
      if (outcome !== "policy-changed") return outcome;
      if (attempt >= MAX_ATTEMPTS) {
        log.error?.("[access] the policy kept changing while CE decided; giving up");
        throw ceUnavailable();
      }
    }
  }

  // The same requestId, door and challenge as the user's last grant, and that credential is still issued (not expired,
  // not revoked by an admin since): answer with it again. No new decision is recorded; it is the same issuance.
  async function replay(input, userId) {
    const last = issuedByRequest.get(userId);
    if (!last) return null;
    if (last.expiresAt <= now()) {
      issuedByRequest.delete(userId);
      return null;
    }
    if (last.requestId !== input.requestId || last.challenge !== input.challenge ||
        JSON.stringify(last.door) !== JSON.stringify(input.door)) return null;
    const row = await pool.query(
      "SELECT 1 FROM credential_issuances WHERE credential_id = $1 AND user_id = $2 AND credential_status = 'issued' AND expires_at > now()",
      [last.issuanceId, userId],
    );
    if (!row.rows.length) {
      issuedByRequest.delete(userId);
      return null;
    }
    return { status: 201, body: last.body };
  }

  function remember(input, userId, outcome) {
    if (outcome.status !== 201) return outcome;
    if (issuedByRequest.size >= REPLAY_PRUNE_AT) {
      for (const [id, entry] of issuedByRequest) if (entry.expiresAt <= now()) issuedByRequest.delete(id);
    }
    const c = outcome.body.credential;
    issuedByRequest.set(userId, {
      requestId: input.requestId,
      door: input.door,
      challenge: input.challenge,
      issuanceId: hexToUuid(c.credentialId),
      expiresAt: Date.parse(c.expiresAt),
      body: outcome.body,
    });
    return outcome;
  }

  async function attemptOnce(input, userId) {
    const { doorId, context } = await loadContext(pool, userId, input.door);

    let result;
    try {
      result = await ce.checkAccess({
        requestId: randomUUID(),
        userId,
        // An unknown door still goes to CE with door null, so CE gives DOOR_UNKNOWN like every other reason.
        doorId: doorId ?? input.door.uuid ?? UNKNOWN_DOOR_ID,
        deviceChallenge: input.challenge,
        context,
      });
    } catch (error) {
      log.error?.(`[access] checkAccess failed: ${error.message}`);
      throw ceUnavailable();
    }
    const evaluatedAt = isTimestamp(result?.evaluated_at) ? result.evaluated_at : new Date().toISOString();
    const knownDoor = doorId ?? null;
    const knownUser = context.user ? userId : null;

    if (result?.decision === "GRANTED") {
      const problem = doorId && context.user
        ? grantedProblem(result, { userId, doorId, challenge: input.challenge, context })
        : "GRANTED without a known user and door";
      if (problem) {
        log.error?.(`[access] CE answered GRANTED with a credential that does not match the request: ${problem}`);
        throw ceUnavailable();
      }
      const { credential: c, issuance: i } = result;
      let stored;
      try {
        stored = await inTransaction(pool, async (client) => {
          if (!(await policyUnchanged(client, { userId, doorId, context, matchedGrantId: result.matched_grant_id }))) {
            return false;
          }
          // The locks above can wait for an admin change; a credential that expired meanwhile is not stored.
          if (Date.parse(i.expires_at) <= Date.now()) return false;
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
          return true;
        });
      } catch (error) {
        // Deadlock or serialization failure against an admin change: decide again with the new state.
        if (error.code === "40P01" || error.code === "40001") return "policy-changed";
        // Another request of this user was granted in between (one 'issued' row per user, migration 0010).
        if (error.code !== "23505") throw error;
        await recordDecision(pool, {
          userId, doorId, decision: "denied", reasonCode: "OUTSTANDING_CREDENTIAL", credentialId: null, evaluatedAt, rssi: input.rssi,
        });
        return denied("OUTSTANDING_CREDENTIAL");
      }
      // The credential CE made is dropped (never stored or sent) and CE is asked again.
      if (!stored) return "policy-changed";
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
  }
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
