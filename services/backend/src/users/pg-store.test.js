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

  test("pagination retains PostgreSQL microseconds", async () => {
    const first = await service.create(
      { email: `micro-${tag}-a@example.com`, fullName: "Micro A", role: "user", initialPassword: "first-password" },
      { id: adminId },
    );
    created.push(first.id);
    const second = await service.create(
      { email: `micro-${tag}-b@example.com`, fullName: "Micro B", role: "user", initialPassword: "first-password" },
      { id: adminId },
    );
    created.push(second.id);
    await pool.query("UPDATE users SET created_at = $2::timestamptz WHERE user_id = $1", [first.id, "2026-01-01T00:00:00.123900Z"]);
    await pool.query("UPDATE users SET created_at = $2::timestamptz WHERE user_id = $1", [second.id, "2026-01-01T00:00:00.123100Z"]);
    const page1 = await service.list(new URLSearchParams({ limit: "1", q: `micro-${tag}-` }));
    const page2 = await service.list(new URLSearchParams({ limit: "1", q: `micro-${tag}-`, cursor: page1.page.nextCursor }));
    assert.deepEqual(page1.data.map((user) => user.id), [first.id]);
    assert.deepEqual(page2.data.map((user) => user.id), [second.id]);
  });

  test("a blocked name update preserves a concurrent demotion and deactivation", async () => {
    const user = await service.create(
      { email: `race-${tag}@example.com`, fullName: "Race User", role: "admin", initialPassword: "first-password" },
      { id: adminId },
    );
    created.push(user.id);
    const blocker = await pool.connect();
    let pending;
    let transactionOpen = false;
    try {
      await blocker.query("BEGIN");
      transactionOpen = true;
      const { rows } = await blocker.query("SELECT pg_backend_pid() AS pid");
      await blocker.query("SELECT user_id FROM users WHERE user_id = $1 FOR UPDATE", [user.id]);
      pending = service.update(user.id, { fullName: "Renamed" }, { id: adminId });
      let blocked = false;
      for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
        const result = await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
          [rows[0].pid],
        );
        blocked = result.rowCount > 0;
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(blocked, "the concurrent update must wait for the row lock");
      await blocker.query(
        "UPDATE users SET system_role = 'member', account_status = 'disabled', token_version = token_version + 1 WHERE user_id = $1",
        [user.id],
      );
      await blocker.query("COMMIT");
      transactionOpen = false;
      const updated = await pending;
      assert.deepEqual(
        { name: updated.fullName, role: updated.role, status: updated.status },
        { name: "Renamed", role: "user", status: "disabled" },
      );
      const result = await pool.query("SELECT token_version FROM users WHERE user_id = $1", [user.id]);
      assert.equal(result.rows[0].token_version, 2);
    } finally {
      if (transactionOpen) await blocker.query("ROLLBACK");
      blocker.release();
      if (pending) await Promise.allSettled([pending]);
    }
  });
});
