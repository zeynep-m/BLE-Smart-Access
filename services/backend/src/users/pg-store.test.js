// Runs only with a database that has migrations 0001, 0003 and 0004 applied:
//   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/ble_access npm test
// Without TEST_DATABASE_URL these tests are skipped.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createPgAuthStore } from "../auth/pg-store.js";
import { hashRefreshToken } from "../auth/service.js";
import { createPgUserStore } from "./pg-store.js";
import { createUserService } from "./service.js";

const url = process.env.TEST_DATABASE_URL;

describe("PostgreSQL user store", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  let pool;
  let service;
  const adminId = randomUUID();
  const tag = adminId.slice(0, 8);
  const created = [];

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
    await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, display_name, system_role)
       VALUES ($1, $2, $2, 'PG Admin', 'admin')`,
      [adminId, `admin-${tag}@example.com`],
    );
    service = createUserService({ store: createPgUserStore(pool) });
  });

  after(async () => {
    const ids = [adminId, ...created];
    await pool.query("DELETE FROM admin_audit_events WHERE actor_user_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM refresh_tokens WHERE user_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [ids]);
    await pool.end();
  });

  test("create, list, search, update, deactivate with audit rows", async () => {
    const actor = { id: adminId };
    const user = await service.create(
      { email: `Mel-${tag}@Example.com`, fullName: "Mel 50%_off", role: "user", initialPassword: "first-password" },
      actor,
    );
    created.push(user.id);
    assert.equal(user.role, "user");
    assert.equal(typeof user.bleId, "number");

    await assert.rejects(
      service.create({ email: `mel-${tag}@example.com`, fullName: "Copy", role: "user", initialPassword: "first-password" }, actor),
      { code: "CONFLICT" },
    );

    const search = await service.list(new URLSearchParams({ q: "50%_off" }));
    assert.deepEqual(search.data.map((row) => row.id), [user.id], "LIKE wildcards are matched literally");

    const page1 = await service.list(new URLSearchParams({ limit: "1", q: tag }));
    const page2 = await service.list(new URLSearchParams({ limit: "1", q: tag, cursor: page1.page.nextCursor }));
    assert.deepEqual([...page1.data, ...page2.data].map((row) => row.id).sort(), [adminId, user.id].sort());

    await createPgAuthStore(pool).insertRefreshToken({
      tokenHash: hashRefreshToken(`token-${tag}`),
      sessionId: randomUUID(),
      userId: user.id,
      client: "mobile",
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });

    const renamed = await service.update(user.id, { fullName: "Mel M." }, actor);
    assert.equal(renamed.fullName, "Mel M.");

    await service.deactivate(user.id, actor);
    const { rows } = await pool.query(
      `SELECT u.account_status, u.token_version,
         (SELECT count(*)::int FROM refresh_tokens r WHERE r.user_id = u.user_id AND r.revoked_at IS NULL) AS live_tokens,
         (SELECT array_agg(action_code ORDER BY occurred_at) FROM admin_audit_events a WHERE a.entity_id = u.user_id) AS actions
       FROM users u WHERE u.user_id = $1`,
      [user.id],
    );
    assert.deepEqual(rows[0], {
      account_status: "disabled",
      token_version: 2,
      live_tokens: 0,
      actions: ["user.create", "user.update", "user.deactivate"],
    });
  });
});
