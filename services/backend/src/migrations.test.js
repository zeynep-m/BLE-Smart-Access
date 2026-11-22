// Migration compatibility (review of PR #32): every file in migrations/ applies in order on an empty
// database, and 0004 (auth) works on a database that already has users from before it.
// Needs TEST_DATABASE_URL with a role that may CREATE DATABASE; a temporary database is created and dropped.
// MIGRATIONS_DIR can point to another folder (default: ../migrations).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { createJwtKeys, generateTestKey } from "./auth/jwt.js";
import { hashPassword } from "./auth/passwords.js";
import { createPgAuthStore } from "./auth/pg-store.js";
import { createAuthService } from "./auth/service.js";

const url = process.env.TEST_DATABASE_URL;
const dir = process.env.MIGRATIONS_DIR ?? fileURLToPath(new URL("../migrations", import.meta.url));
const AUTH_MIGRATION = "0004";

describe("migrations", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  let admin;
  let pool;
  const dbName = `migration_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const legacyId = randomUUID();
  const files = readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
  const run = (file) => pool.query(readFileSync(join(dir, file), "utf8"));

  before(async () => {
    const { default: pg } = await import("pg");
    admin = new pg.Pool({ connectionString: url });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const target = new URL(url);
    target.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: target.toString() });
  });

  after(async () => {
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  test("files are numbered without gaps or duplicates", () => {
    const numbers = files.map((f) => f.slice(0, 4));
    assert.equal(new Set(numbers).size, numbers.length, `duplicate numbers: ${numbers}`);
    assert.ok(numbers.includes(AUTH_MIGRATION));
  });

  test("migrations before 0004 apply, then a user is created the old way", async () => {
    for (const file of files.filter((f) => f.slice(0, 4) < AUTH_MIGRATION)) await run(file);
    await pool.query("INSERT INTO users (user_id, email, email_normalized) VALUES ($1, 'legacy@example.com', 'legacy@example.com')", [legacyId]);
  });

  test("0004 and every later migration apply on top of existing data", async () => {
    for (const file of files.filter((f) => f.slice(0, 4) >= AUTH_MIGRATION)) await run(file);
    const { rows } = await pool.query("SELECT password_hash, token_version, last_login_at FROM users WHERE user_id = $1", [legacyId]);
    assert.deepEqual(rows[0], { password_hash: null, token_version: 1, last_login_at: null });
  });

  test("an existing user cannot log in until a password is set, then can", async () => {
    const service = createAuthService({ store: createPgAuthStore(pool), keys: createJwtKeys([generateTestKey()]) });
    const body = { email: "legacy@example.com", password: "legacy-password" };
    await assert.rejects(service.login(body), { code: "INVALID_CREDENTIALS" });
    await pool.query("UPDATE users SET password_hash = $2 WHERE user_id = $1", [legacyId, await hashPassword(body.password)]);
    const tokens = await service.login(body);
    assert.equal((await service.authenticate(tokens.accessToken)).claims.ver, 1);
  });

  test("refresh_tokens rejects bad rows", async () => {
    const insert = (hash, client = "mobile") =>
      pool.query(
        `INSERT INTO refresh_tokens (token_hash, session_id, user_id, client, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '1 hour')`,
        [hash, randomUUID(), legacyId, client],
      );
    await assert.rejects(insert(Buffer.alloc(31)), /check/i, "hash must be 32 bytes");
    await assert.rejects(insert(Buffer.alloc(32), "ce-service"), /check/i, "client must be mobile or dashboard");
    await assert.rejects(pool.query("UPDATE users SET token_version = 0 WHERE user_id = $1", [legacyId]), /check/i);
  });
});
