// Security review checks for PR #32 (SW-T11/SW-T6). One test per review point:
// RS256 claims and expiry, JWKS and key rotation, refresh rotation and reuse,
// token_version invalidation, production key configuration.
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { AUDIENCE, ISSUER, createJwtKeys, generateTestKey, loadJwtKeysFromEnv } from "./jwt.js";
import { createMemoryAuthStore } from "./memory-store.js";
import { hashPassword } from "./passwords.js";
import { createAuthService } from "./service.js";

const NOW = 1_800_000_000; // fixed clock, seconds
const USER_ID = randomUUID();
const PASSWORD = "correct horse battery";
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

const claims = (extra = {}) => ({
  iss: ISSUER, aud: AUDIENCE, sub: USER_ID, role: "user", sid: randomUUID(), ver: 1, client: "mobile",
  jti: randomUUID(), iat: NOW, nbf: NOW, exp: NOW + 900, ...extra,
});

const codeOf = (fn) => {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  return "OK";
};

async function setup() {
  const keys = createJwtKeys([generateTestKey("k1")]);
  const store = createMemoryAuthStore();
  store.addUser({ id: USER_ID, email: "user@example.com", role: "member", passwordHash: await hashPassword(PASSWORD) });
  let clock = NOW * 1000;
  const service = createAuthService({ store, keys, now: () => new Date(clock) });
  return { keys, store, service, tick: (seconds) => (clock += seconds * 1000) };
}

describe("RS256 claims and expiry", () => {
  const keys = createJwtKeys([generateTestKey("k1")]);
  const verify = (payload, at = NOW) => codeOf(() => keys.verify(keys.sign(payload), { nowSeconds: at }));

  test("issuer and audience must match", () => {
    assert.equal(verify(claims()), "OK");
    assert.equal(verify(claims({ iss: "someone-else" })), "TOKEN_INVALID");
    assert.equal(verify(claims({ aud: "ce-security" })), "TOKEN_INVALID");
  });

  test("exp is required and enforced with 30 s leeway", () => {
    assert.equal(verify(claims(), NOW + 900 + 29), "OK");
    assert.equal(verify(claims(), NOW + 900 + 30), "TOKEN_EXPIRED");
    assert.equal(verify(claims({ exp: undefined })), "TOKEN_INVALID");
    assert.equal(verify(claims({ exp: "9999999999" })), "TOKEN_INVALID");
  });

  test("nbf and iat in the future are rejected beyond the leeway", () => {
    assert.equal(verify(claims({ nbf: NOW + 20, iat: NOW + 20 })), "OK");
    assert.equal(verify(claims({ nbf: NOW + 120 })), "TOKEN_INVALID");
    assert.equal(verify(claims({ iat: NOW + 120 })), "TOKEN_INVALID");
    assert.equal(verify(claims({ iat: undefined })), "TOKEN_INVALID");
  });

  test("HS256 signed with the public key (algorithm confusion) is rejected", () => {
    const { publicKey } = generateTestKey("k1");
    const pem = publicKey.export({ type: "spki", format: "pem" });
    const data = `${b64({ alg: "HS256", typ: "JWT", kid: "k1" })}.${b64(claims())}`;
    const forged = `${data}.${createHmac("sha256", pem).update(data).digest("base64url")}`;
    assert.equal(codeOf(() => keys.verify(forged, { nowSeconds: NOW })), "TOKEN_INVALID");
  });

  test("unknown kid and a different key with the same kid are rejected", () => {
    const other = createJwtKeys([generateTestKey("k1")]);
    const stranger = createJwtKeys([generateTestKey("k9")]);
    assert.equal(codeOf(() => keys.verify(other.sign(claims()), { nowSeconds: NOW })), "TOKEN_INVALID");
    assert.equal(codeOf(() => keys.verify(stranger.sign(claims()), { nowSeconds: NOW })), "TOKEN_INVALID");
  });

  test("a token signed by our key but missing user claims is not accepted as a user token", async () => {
    const { keys: k, service } = await setup();
    for (const extra of [{ ver: undefined }, { ver: 0 }, { sub: "not-a-uuid" }, { sid: undefined }, { client: "ce" },
      { role: "root" }, { jti: undefined }]) {
      await assert.rejects(service.authenticate(k.sign(claims(extra))), { code: "TOKEN_INVALID" }, JSON.stringify(extra));
    }
    await service.authenticate(k.sign(claims())); // control: the full claim set passes
  });

  test("role claim must match the user's current role", async () => {
    const { keys: k, service } = await setup();
    await assert.rejects(service.authenticate(k.sign(claims({ role: "admin" }))), { code: "TOKEN_INVALID" });
  });
});

describe("JWKS and key rotation", () => {
  test("JWKS has only public parts and the kid from the token header", () => {
    const keys = createJwtKeys([generateTestKey("k1")]);
    const [jwk] = keys.jwks().keys;
    for (const secret of ["d", "p", "q", "dp", "dq", "qi"]) assert.equal(jwk[secret], undefined, secret);
    const header = JSON.parse(Buffer.from(keys.sign(claims()).split(".")[0], "base64url"));
    assert.deepEqual(header, { alg: "RS256", typ: "JWT", kid: jwk.kid });
  });

  test("after rotation, old tokens verify while the old public key is listed, and fail once it is removed", () => {
    const oldKey = generateTestKey("2026-11");
    const newKey = generateTestKey("2026-12");
    const oldToken = createJwtKeys([oldKey]).sign(claims());
    const rotated = createJwtKeys([newKey, { kid: oldKey.kid, publicKey: oldKey.publicKey }]);
    assert.equal(rotated.kid, "2026-12", "the new key signs");
    assert.deepEqual(rotated.jwks().keys.map((k) => k.kid), ["2026-12", "2026-11"]);
    assert.equal(codeOf(() => rotated.verify(oldToken, { nowSeconds: NOW })), "OK");
    const later = createJwtKeys([newKey]);
    assert.equal(codeOf(() => later.verify(oldToken, { nowSeconds: NOW })), "TOKEN_INVALID");
  });
});

describe("production key configuration", () => {
  const pem = (key) => key.export({ type: key.type === "private" ? "pkcs8" : "spki", format: "pem" });
  const files = {};
  const read = (path) => files[path];
  const quiet = () => {};
  const current = generateTestKey("x");
  const old = generateTestKey("y");
  files["/run/jwt.pem"] = pem(current.privateKey);
  files["/run/old.pub"] = pem(old.publicKey);
  files["/run/weak.pem"] = pem(generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey);
  files["/run/ec.pem"] = pem(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey);

  test("production refuses to start without a persistent key file or an explicit kid", () => {
    assert.throws(() => loadJwtKeysFromEnv({ NODE_ENV: "production" }, { read }), /JWT_PRIVATE_KEY_FILE/);
    assert.throws(() => loadJwtKeysFromEnv({ NODE_ENV: "production", JWT_PRIVATE_KEY_FILE: "/run/jwt.pem" }, { read }),
      /JWT_KID/);
  });

  test("the key file is used as is, so tokens survive a restart", () => {
    const env = { NODE_ENV: "production", JWT_PRIVATE_KEY_FILE: "/run/jwt.pem", JWT_KID: "2026-11" };
    const token = loadJwtKeysFromEnv(env, { read }).sign(claims());
    const afterRestart = loadJwtKeysFromEnv(env, { read });
    assert.equal(codeOf(() => afterRestart.verify(token, { nowSeconds: NOW })), "OK");
  });

  test("weak or non-RSA keys are refused", () => {
    for (const file of ["/run/weak.pem", "/run/ec.pem"]) {
      assert.throws(() => loadJwtKeysFromEnv({ JWT_PRIVATE_KEY_FILE: file, JWT_KID: "k" }, { read }), /RSA key/);
    }
  });

  test("previous public keys are published for rotation", () => {
    const keys = loadJwtKeysFromEnv(
      { JWT_PRIVATE_KEY_FILE: "/run/jwt.pem", JWT_KID: "new", JWT_PREVIOUS_PUBLIC_KEY_FILES: "old=/run/old.pub" },
      { read },
    );
    assert.deepEqual(keys.jwks().keys.map((k) => k.kid), ["new", "old"]);
    assert.throws(() => loadJwtKeysFromEnv({ JWT_PREVIOUS_PUBLIC_KEY_FILES: "broken" }, { read, warn: quiet }), /kid=path/);
  });

  test("outside production a temporary key is used with a warning", () => {
    const warnings = [];
    loadJwtKeysFromEnv({}, { read, warn: (m) => warnings.push(m) });
    assert.equal(warnings.length, 1);
  });
});

describe("refresh rotation, reuse detection and token_version", () => {
  test("each refresh returns a new token; the old one is single-use", async () => {
    const { service } = await setup();
    const first = await service.login({ email: "user@example.com", password: PASSWORD });
    const second = await service.refresh(first.refreshToken);
    assert.notEqual(second.refreshToken, first.refreshToken);
    await assert.rejects(service.refresh(first.refreshToken), { code: "TOKEN_INVALID" });
  });

  test("reuse revokes every token of the session, including the newest one", async () => {
    const { service } = await setup();
    const first = await service.login({ email: "user@example.com", password: PASSWORD });
    const second = await service.refresh(first.refreshToken);
    await assert.rejects(service.refresh(first.refreshToken)); // attacker replays the stolen token
    await assert.rejects(service.refresh(second.refreshToken), { code: "TOKEN_INVALID" });
  });

  test("two parallel refreshes with the same token: one wins, the session is revoked", async () => {
    const { service } = await setup();
    const { refreshToken } = await service.login({ email: "user@example.com", password: PASSWORD });
    const results = await Promise.allSettled([service.refresh(refreshToken), service.refresh(refreshToken)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const winner = results.find((r) => r.status === "fulfilled").value;
    await assert.rejects(service.refresh(winner.refreshToken), { code: "TOKEN_INVALID" });
  });

  test("expired refresh token is refused", async () => {
    const { service, tick } = await setup();
    const { refreshToken } = await service.login({ email: "user@example.com", password: PASSWORD });
    tick(7 * 24 * 60 * 60 + 1);
    await assert.rejects(service.refresh(refreshToken), /expired/);
  });

  test("disabled user: access token and refresh token both stop working", async () => {
    const { service, store } = await setup();
    const { accessToken, refreshToken } = await service.login({ email: "user@example.com", password: PASSWORD });
    store.users.get(USER_ID).status = "disabled";
    await assert.rejects(service.authenticate(accessToken), { code: "TOKEN_INVALID" });
    await assert.rejects(service.refresh(refreshToken), { code: "TOKEN_INVALID" });
  });

  test("token_version bump kills access tokens; tokens issued after it work", async () => {
    const { service, store } = await setup();
    const { accessToken } = await service.login({ email: "user@example.com", password: PASSWORD });
    store.users.get(USER_ID).tokenVersion = 2;
    await assert.rejects(service.authenticate(accessToken), { code: "TOKEN_INVALID" });
    const fresh = await service.login({ email: "user@example.com", password: PASSWORD });
    assert.equal((await service.authenticate(fresh.accessToken)).claims.ver, 2);
  });

  test("access tokens expire after 15 minutes", async () => {
    const { service, tick } = await setup();
    const { accessToken } = await service.login({ email: "user@example.com", password: PASSWORD });
    tick(15 * 60 + 30);
    await assert.rejects(service.authenticate(accessToken), { code: "TOKEN_EXPIRED" });
  });
});
