// Local setup (review of PR #36): `docker compose up -d db` on an empty volume must apply every backend
// migration in order and only then load database/seed.sql. PostgreSQL runs /docker-entrypoint-initdb.d
// files in name order, so this test reads the mounts from docker-compose.yml and checks that order.
// The second part replays the same files on a temporary database (TEST_DATABASE_URL, needs CREATE DATABASE).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const migrationsDir = join(root, "services/backend/migrations");
const url = process.env.TEST_DATABASE_URL;

// "- ./host/path:/docker-entrypoint-initdb.d/name.sql:ro" lines of the db service, sorted the way PostgreSQL runs them.
function initMounts() {
  const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  const mounts = [...compose.matchAll(/^\s*-\s*\.\/(\S+?):\/docker-entrypoint-initdb\.d\/([^:\s]+)(?::ro)?\s*$/gm)].map(
    ([, source, target]) => ({ source, target }),
  );
  return mounts.sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
}

const migrationFiles = () => readdirSync(migrationsDir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();

describe("docker compose database init", () => {
  test("mounts every migration, in order, and the seed last", () => {
    const sources = initMounts().map((m) => m.source);
    const expected = [...migrationFiles().map((f) => `services/backend/migrations/${f}`), "database/seed.sql"];
    assert.deepEqual(sources, expected);
  });

  describe("on an empty database", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
    let admin;
    let pool;
    const dbName = `compose_init_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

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

    test("the init files run without errors and the seed users can get a password", async () => {
      for (const { source } of initMounts()) await pool.query(readFileSync(join(root, source), "utf8"));
      const { rows } = await pool.query(
        "SELECT count(*)::int AS users, bool_and(token_version = 1) AS fresh FROM users",
      );
      assert.ok(rows[0].users > 0, "seed loaded");
      assert.equal(rows[0].fresh, true, "0004 columns exist with defaults");
      const doors = await pool.query("SELECT DISTINCT offline_mode, fail_mode FROM doors");
      assert.deepEqual(doors.rows, [{ offline_mode: "enabled", fail_mode: "fail_secure" }], "0005 columns exist");
    });
  });
});
