// Runs only with a database that has migrations 0001, 0003 and 0004 applied:
//   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/ble_access npm test
// Needs the `pg` package. Without TEST_DATABASE_URL these tests are skipped.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createJwtKeys, generateTestKey } from "./jwt.js";
import { hashPassword } from "./passwords.js";
import { createPgAuthStore } from "./pg-store.js";
import { createAuthService } from "./service.js";

const url = process.env.TEST_DATABASE_URL;

describe("PostgreSQL auth store", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  let pool;
  let service;
  const userId = randomUUID();
  const email = `pg-test-${userId}@example.com`;

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
    await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, display_name, system_role, password_hash)
       VALUES ($1, $2, $2, 'PG Test', 'admin', $3)`,
      [userId, email, await hashPassword("pg-test-password")],
    );
    service = createAuthService({ store: createPgAuthStore(pool), keys: createJwtKeys([generateTestKey()]) });
  });

  after(async () => {
    await pool.query("DELETE FROM refresh_tokens WHERE user_id = $1", [userId]);
    await pool.query("DELETE FROM users WHERE user_id = $1", [userId]);
    await pool.end();
  });

  test("login, refresh, reuse detection and token_version against the real tables", async () => {
    const first = await service.login({ email, password: "pg-test-password", client: "dashboard" });
    assert.equal(first.user.role, "admin");
    assert.equal(typeof first.user.bleId, "number");

    const second = await service.refresh(first.refreshToken);
    await assert.rejects(service.refresh(first.refreshToken), { code: "TOKEN_INVALID" });
    await assert.rejects(service.refresh(second.refreshToken), { code: "TOKEN_INVALID" });

    const { rows } = await pool.query(
      "SELECT count(*)::int AS revoked FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NOT NULL",
      [userId],
    );
    assert.equal(rows[0].revoked, 2);

    const third = await service.login({ email, password: "pg-test-password" });
    await service.authenticate(third.accessToken);
    await pool.query("UPDATE users SET token_version = token_version + 1 WHERE user_id = $1", [userId]);
    await assert.rejects(service.authenticate(third.accessToken), { code: "TOKEN_INVALID" });
  });

  test("parallel refreshes with one token: exactly one wins and the session dies", async () => {
    const { refreshToken } = await service.login({ email, password: "pg-test-password" });
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => service.refresh(refreshToken)));
    const winners = results.filter((r) => r.status === "fulfilled");
    assert.equal(winners.length, 1);
    await assert.rejects(service.refresh(winners[0].value.refreshToken), { code: "TOKEN_INVALID" });
  });
});
