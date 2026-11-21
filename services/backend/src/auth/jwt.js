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
      if (header.alg !== "RS256") throw tokenInvalid("Unsupported token algorithm");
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
      if (payload.iss !== ISSUER || payload.aud !== audience) throw tokenInvalid();
      if (typeof payload.exp !== "number" || payload.exp + LEEWAY_SECONDS <= nowSeconds) throw tokenExpired();
      if (typeof payload.nbf === "number" && payload.nbf - LEEWAY_SECONDS > nowSeconds) throw tokenInvalid();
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

// Reads JWT_PRIVATE_KEY_FILE (PEM) and JWT_KID. Outside production, a missing key
// file gives a temporary key so `npm start` works; tokens then die on restart.
export function loadJwtKeysFromEnv(env = process.env) {
  const kid = env.JWT_KID ?? "dev-local";
  if (env.JWT_PRIVATE_KEY_FILE) {
    const privateKey = createPrivateKey(readFileSync(env.JWT_PRIVATE_KEY_FILE));
    return createJwtKeys([{ kid, privateKey, publicKey: createPublicKey(privateKey) }]);
  }
  if (env.NODE_ENV === "production") {
    throw new Error("JWT_PRIVATE_KEY_FILE must be set in production");
  }
  console.warn("JWT_PRIVATE_KEY_FILE is not set: using a temporary development key.");
  return createJwtKeys([generateTestKey(kid)]);
}

export function generateTestKey(kid = "test") {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, privateKey, publicKey };
}
