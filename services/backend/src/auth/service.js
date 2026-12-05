// Login, refresh, logout and access-token checks (SW-T11, SW-T6 sections 2-3).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { forbidden, invalidCredentials, tokenInvalid, validationFailed } from "./errors.js";
import { AUDIENCE, ISSUER } from "./jwt.js";
import { DUMMY_HASH, verifyPassword } from "./passwords.js";
import { createLoginLimiter } from "./rate-limit.js";

export const ACCESS_TOKEN_SECONDS = 15 * 60;
export const REFRESH_TOKEN_SECONDS = { mobile: 7 * 24 * 60 * 60, dashboard: 12 * 60 * 60 };
const CLIENTS = ["mobile", "dashboard"];

export const normalizeEmail = (email) => email.trim().toLowerCase();
export const hashRefreshToken = (token) => createHash("sha256").update(token).digest();

// DB stores `member`; the API and tokens say `user` (SW-T4 Role schema).
export const apiRole = (dbRole) => (dbRole === "admin" ? "admin" : "user");

export function toApiUser(user) {
  const result = {
    id: user.id,
    email: user.email,
    fullName: user.displayName ?? "",
    role: apiRole(user.role),
    status: user.status,
    phoneDeviceId: null,
    lastLoginAt: user.lastLoginAt ? new Date(user.lastLoginAt).toISOString() : null,
    createdAt: new Date(user.createdAt).toISOString(),
    updatedAt: new Date(user.updatedAt).toISOString(),
  };
  if (user.bleId != null) result.bleId = Number(user.bleId);
  return result;
}

function validateLogin(body) {
  const details = [];
  const { email, password, client = "mobile" } = body;
  if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email.trim())) {
    details.push({ field: "email", issue: "must be a valid email address" });
  }
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    details.push({ field: "password", issue: "must be 8 to 128 characters" });
  }
  if (!CLIENTS.includes(client)) {
    details.push({ field: "client", issue: "must be mobile or dashboard" });
  }
  if (details.length) throw validationFailed(details);
  return { email: normalizeEmail(email), password, client };
}

// User access tokens must carry every claim from SW-T6 section 2 with the right type.
// A token signed by our key but shaped differently (e.g. a future service token) is not a user token.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function hasUserClaims(claims) {
  return (
    typeof claims.sub === "string" && UUID.test(claims.sub) &&
    typeof claims.sid === "string" && UUID.test(claims.sid) &&
    Number.isInteger(claims.ver) && claims.ver > 0 &&
    ["admin", "user"].includes(claims.role) &&
    CLIENTS.includes(claims.client) &&
    typeof claims.jti === "string"
  );
}

export function createAuthService({ store, keys, limiter = createLoginLimiter(), now = () => new Date() }) {
  const nowSeconds = () => Math.floor(now().getTime() / 1000);

  async function issueTokens(user, { sessionId, client }) {
    const issuedAt = nowSeconds();
    const accessToken = keys.sign({
      iss: ISSUER,
      aud: AUDIENCE,
      sub: user.id,
      role: apiRole(user.role),
      sid: sessionId,
      ver: user.tokenVersion,
      client,
      jti: randomUUID(),
      iat: issuedAt,
      nbf: issuedAt,
      exp: issuedAt + ACCESS_TOKEN_SECONDS,
    });
    const refreshToken = randomBytes(32).toString("base64url");
    await store.insertRefreshToken({
      tokenHash: hashRefreshToken(refreshToken),
      sessionId,
      userId: user.id,
      client,
      issuedAt: new Date(issuedAt * 1000),
      expiresAt: new Date((issuedAt + REFRESH_TOKEN_SECONDS[client]) * 1000),
    });
    return {
      accessToken,
      refreshToken,
      tokenType: "Bearer",
      expiresIn: ACCESS_TOKEN_SECONDS,
      user: toApiUser(user),
    };
  }

  return {
    async login(body) {
      const { email, password, client } = validateLogin(body);
      limiter.check(email);
      const user = await store.findUserByEmail(email);
      const passwordOk = await verifyPassword(password, user?.passwordHash ?? DUMMY_HASH);
      if (!user || !user.passwordHash || !passwordOk || user.status !== "active") {
        limiter.fail(email);
        throw invalidCredentials();
      }
      limiter.reset(email);
      if (client === "dashboard" && user.role !== "admin") {
        throw forbidden("Only admins can log in to the dashboard");
      }
      const loggedInAt = now();
      await store.recordLogin(user.id, loggedInAt);
      return issueTokens({ ...user, lastLoginAt: loggedInAt }, { sessionId: randomUUID(), client });
    },

    // Rotating, single-use refresh tokens. Reusing one revokes the whole session.
    async refresh(refreshToken) {
      if (typeof refreshToken !== "string" || refreshToken.length === 0) throw tokenInvalid();
      const tokenHash = hashRefreshToken(refreshToken);
      const row = await store.findRefreshToken(tokenHash);
      if (!row) throw tokenInvalid();
      if (!CLIENTS.includes(row.client)) throw new Error("Invalid refresh token client");
      const at = now();
      if (row.usedAt || row.revokedAt || row.sessionRevoked) {
        await store.revokeSession(row.sessionId, at);
        throw tokenInvalid("Refresh token was already used; please log in again");
      }
      if (new Date(row.expiresAt) <= at) throw tokenInvalid("Refresh token has expired");
      // Conditional update: if two requests race, only one wins; the other counts as reuse.
      if (!(await store.markRefreshTokenUsed(tokenHash, at))) {
        await store.revokeSession(row.sessionId, at);
        throw tokenInvalid("Refresh token was already used; please log in again");
      }
      const user = await store.findUserById(row.userId);
      if (!user || user.status !== "active") {
        await store.revokeSession(row.sessionId, at);
        throw tokenInvalid();
      }
      const tokens = await issueTokens(user, { sessionId: row.sessionId, client: row.client });
      return { ...tokens, client: row.client };
    },

    async logout(auth) {
      await store.revokeSession(auth.claims.sid, now());
    },

    // Access-token check for every protected route (SW-T6 section 2, steps 1-3).
    async authenticate(token) {
      const claims = keys.verify(token, { nowSeconds: nowSeconds() });
      if (!hasUserClaims(claims)) throw tokenInvalid();
      const user = await store.findUserById(claims.sub);
      // ver must equal the user's token_version: disabling a user, changing the role or
      // "revoke access" bumps it, which kills every access token issued before.
      if (!user || user.status !== "active" || claims.ver !== user.tokenVersion || claims.role !== apiRole(user.role)) {
        throw tokenInvalid();
      }
      return { claims, user };
    },
  };
}
