// Service tokens for CE services (SW-T33, SW-T6): POST /api/v1/auth/service-token.
// Client credentials -> 5-minute RS256 JWT signed with the same keys and JWKS as user tokens,
// but with its own audience, so a service token is never accepted as a user token and the other way round.
import { randomUUID } from "node:crypto";
import { forbidden, tokenInvalid, validationFailed } from "./errors.js";
import { ISSUER } from "./jwt.js";
import { DUMMY_HASH, verifyPassword } from "./passwords.js";
import { createLoginLimiter } from "./rate-limit.js";

export const SERVICE_AUDIENCE = "bleaccess-service";
export const SERVICE_TOKEN_SECONDS = 5 * 60;

// Fixed per client: what each CE service may do on the backend.
export const SERVICE_SCOPES = {
  "ce-risk": ["logs:read", "risk:write"],
  "ce-assistant": ["logs:read"],
  "ce-policy-engine": ["logs:read"],
};
export const SERVICE_CLIENT_IDS = Object.keys(SERVICE_SCOPES);

function validate(body) {
  const details = [];
  const { clientId, clientSecret } = body;
  if (!SERVICE_CLIENT_IDS.includes(clientId)) {
    details.push({ field: "clientId", issue: `must be one of ${SERVICE_CLIENT_IDS.join(", ")}` });
  }
  if (typeof clientSecret !== "string" || clientSecret.length < 1 || clientSecret.length > 256) {
    details.push({ field: "clientSecret", issue: "must be a string of 1 to 256 characters" });
  }
  if (details.length) throw validationFailed(details);
  return { clientId, clientSecret };
}

const hasServiceClaims = (claims) =>
  claims.role === "service" &&
  SERVICE_CLIENT_IDS.includes(claims.sub) &&
  claims.client === claims.sub &&
  Number.isInteger(claims.ver) && claims.ver > 0 &&
  typeof claims.scope === "string" &&
  typeof claims.jti === "string";

// store: { findServiceClient(clientId) -> { clientId, secretHash, secretVersion, status } | null,
//          recordServiceToken(clientId, at) }
// Failed secrets are counted per client AND source address, so someone guessing secrets from one
// address cannot lock the real CE service out (it calls from another address and still gets tokens).
// The source is the TCP peer address: the backend is not behind a reverse proxy, so X-Forwarded-For
// is not trusted (anyone could set it).
export function createServiceTokenService({ store, keys, now = () => new Date(), limiter = createLoginLimiter({ now: () => now().getTime() }) }) {
  const nowSeconds = () => Math.floor(now().getTime() / 1000);

  return {
    // source: the caller's address (request.socket.remoteAddress).
    async issue(body, { source = "unknown" } = {}) {
      const { clientId, clientSecret } = validate(body);
      const limitKey = `service:${clientId}:${source}`;
      limiter.check(limitKey);
      const client = await store.findServiceClient(clientId);
      const secretOk = await verifyPassword(clientSecret, client?.secretHash ?? DUMMY_HASH);
      if (!client || !secretOk || client.status !== "active") {
        limiter.fail(limitKey);
        throw tokenInvalid("Client id or secret is wrong");
      }
      limiter.reset(limitKey);
      const issuedAt = nowSeconds();
      const scope = SERVICE_SCOPES[clientId].join(" ");
      const accessToken = keys.sign({
        iss: ISSUER,
        aud: SERVICE_AUDIENCE,
        sub: clientId,
        client: clientId,
        role: "service",
        scope,
        ver: client.secretVersion,
        jti: randomUUID(),
        iat: issuedAt,
        nbf: issuedAt,
        exp: issuedAt + SERVICE_TOKEN_SECONDS,
      });
      await store.recordServiceToken(clientId, now());
      return { accessToken, tokenType: "Bearer", expiresIn: SERVICE_TOKEN_SECONDS, scope };
    },

    // Checks a service token and that it carries `scope`. Disabled clients and replaced secrets
    // (secret_version bumped) are refused at once.
    async authenticate(token, scope) {
      const claims = keys.verify(token, { nowSeconds: nowSeconds(), audience: SERVICE_AUDIENCE });
      if (!hasServiceClaims(claims)) throw tokenInvalid();
      const client = await store.findServiceClient(claims.sub);
      if (!client || client.status !== "active" || client.secretVersion !== claims.ver) throw tokenInvalid();
      const scopes = claims.scope.split(" ");
      // Only scopes the client may still have count, even if an older token listed more.
      if (scope && !(scopes.includes(scope) && SERVICE_SCOPES[claims.sub].includes(scope))) {
        throw forbidden(`Token lacks scope ${scope}`);
      }
      return { claims, client: { id: claims.sub, scopes } };
    },
  };
}

// Without verifying anything: is this bearer token meant for services? Used only to pick which full
// check to run (user or service); each check verifies signature and audience itself.
export function looksLikeServiceToken(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return payload?.aud === SERVICE_AUDIENCE;
  } catch {
    return false;
  }
}

export function createMemoryServiceClientStore() {
  const clients = new Map();
  return {
    clients,
    add(client) {
      clients.set(client.clientId, { secretVersion: 1, status: "active", lastTokenAt: null, ...client });
    },
    async findServiceClient(clientId) {
      return clients.get(clientId) ?? null;
    },
    async recordServiceToken(clientId, at) {
      const client = clients.get(clientId);
      if (client) client.lastTokenAt = at;
    },
  };
}

export function createPgServiceClientStore(db) {
  return {
    async findServiceClient(clientId) {
      const { rows } = await db.query(
        `SELECT client_id, secret_hash, secret_version, client_status FROM service_clients WHERE client_id = $1`,
        [clientId],
      );
      const row = rows[0];
      return row
        ? { clientId: row.client_id, secretHash: row.secret_hash, secretVersion: row.secret_version, status: row.client_status }
        : null;
    },
    async recordServiceToken(clientId, at) {
      await db.query("UPDATE service_clients SET last_token_at = $2 WHERE client_id = $1", [clientId, at]);
    },
  };
}
