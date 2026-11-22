// RS256 access tokens (SW-T6 section 2) with Node's built-in crypto.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { tokenExpired, tokenInvalid } from "./errors.js";

export const ISSUER = "bleaccess-backend";
export const AUDIENCE = "bleaccess-api";
const LEEWAY_SECONDS = 30;

const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

function decodePart(part) {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    throw tokenInvalid();
  }
}

// keys: [{ kid, privateKey? , publicKey }]; the first key with a private key signs.
export function createJwtKeys(keys) {
  const signingKey = keys.find((key) => key.privateKey);
  if (!signingKey) throw new Error("No JWT signing key configured");
  const publicKeys = new Map(keys.map((key) => [key.kid, key.publicKey]));

  return {
    kid: signingKey.kid,

    sign(payload) {
      const header = { alg: "RS256", typ: "JWT", kid: signingKey.kid };
      const data = `${encode(header)}.${encode(payload)}`;
      const signature = sign("sha256", Buffer.from(data), signingKey.privateKey);
      return `${data}.${signature.toString("base64url")}`;
    },

    // Checks signature, alg, kid, iss, aud, exp, nbf. Returns the payload.
    verify(token, { nowSeconds = Math.floor(Date.now() / 1000), audience = AUDIENCE } = {}) {
      if (typeof token !== "string") throw tokenInvalid();
      const parts = token.split(".");
      if (parts.length !== 3) throw tokenInvalid();
      const header = decodePart(parts[0]);
      // Only RS256: blocks "alg: none" and HS256-with-the-public-key confusion.
      if (header.alg !== "RS256") throw tokenInvalid("Unsupported token algorithm");
      if (header.typ !== undefined && header.typ !== "JWT") throw tokenInvalid();
      const publicKey = publicKeys.get(header.kid);
      if (!publicKey) throw tokenInvalid("Unknown signing key");
      const valid = verify(
        "sha256",
        Buffer.from(`${parts[0]}.${parts[1]}`),
        publicKey,
        Buffer.from(parts[2], "base64url"),
      );
      if (!valid) throw tokenInvalid();
      const payload = decodePart(parts[1]);
      if (payload === null || typeof payload !== "object") throw tokenInvalid();
      if (payload.iss !== ISSUER || payload.aud !== audience) throw tokenInvalid();
      if (!Number.isInteger(payload.exp) || !Number.isInteger(payload.iat)) throw tokenInvalid();
      if (payload.exp + LEEWAY_SECONDS <= nowSeconds) throw tokenExpired();
      if (payload.nbf !== undefined && (!Number.isInteger(payload.nbf) || payload.nbf - LEEWAY_SECONDS > nowSeconds)) {
        throw tokenInvalid();
      }
      if (payload.iat - LEEWAY_SECONDS > nowSeconds) throw tokenInvalid();
      return payload;
    },

    // GET /.well-known/jwks.json
    jwks() {
      return {
        keys: [...publicKeys].map(([kid, publicKey]) => {
          const { kty, n, e } = publicKey.export({ format: "jwk" });
          return { kty, kid, use: "sig", alg: "RS256", n, e };
        }),
      };
    },
  };
}

const MIN_RSA_BITS = 2048;

function checkRsaKey(key, name) {
  if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails.modulusLength < MIN_RSA_BITS) {
    throw new Error(`${name} must be an RSA key of at least ${MIN_RSA_BITS} bits`);
  }
  return key;
}

// JWT_PREVIOUS_PUBLIC_KEY_FILES="old-kid=/run/secrets/jwt-old.pub,older-kid=/path"
// Public keys of earlier signing keys stay in JWKS during rotation, so tokens they signed
// keep working until they expire (at most 15 minutes after the switch).
function previousKeys(value, read) {
  if (!value) return [];
  return value.split(",").map((entry) => {
    const [kid, file] = entry.split("=").map((part) => part?.trim());
    if (!kid || !file) throw new Error("JWT_PREVIOUS_PUBLIC_KEY_FILES entries must look like kid=path");
    return { kid, publicKey: checkRsaKey(createPublicKey(read(file)), `Public key ${kid}`) };
  });
}

// Reads JWT_PRIVATE_KEY_FILE (PEM), JWT_KID and JWT_PREVIOUS_PUBLIC_KEY_FILES.
// Production refuses to start without a persistent key and an explicit kid.
// Outside production, a missing key file gives a temporary key so `npm start` works;
// tokens then die on restart.
export function loadJwtKeysFromEnv(env = process.env, { read = readFileSync, warn = console.warn } = {}) {
  const production = env.NODE_ENV === "production";
  if (production && !env.JWT_PRIVATE_KEY_FILE) throw new Error("JWT_PRIVATE_KEY_FILE must be set in production");
  if (production && !env.JWT_KID) throw new Error("JWT_KID must be set in production");
  const kid = env.JWT_KID ?? "dev-local";
  const previous = previousKeys(env.JWT_PREVIOUS_PUBLIC_KEY_FILES, read);
  if (previous.some((key) => key.kid === kid)) throw new Error("A previous key cannot reuse the current JWT_KID");
  if (env.JWT_PRIVATE_KEY_FILE) {
    const privateKey = checkRsaKey(createPrivateKey(read(env.JWT_PRIVATE_KEY_FILE)), "JWT_PRIVATE_KEY_FILE");
    return createJwtKeys([{ kid, privateKey, publicKey: createPublicKey(privateKey) }, ...previous]);
  }
  warn("JWT_PRIVATE_KEY_FILE is not set: using a temporary development key.");
  return createJwtKeys([generateTestKey(kid), ...previous]);
}

export function generateTestKey(kid = "test") {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, privateKey, publicKey };
}
