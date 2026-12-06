import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { createAdminRoutes } from "./admin-routes.js";
import { createDashboardHandlers } from "./dashboard.js";

const range = new URLSearchParams({ from: "2026-03-08T00:00:00Z", to: "2026-03-09T00:00:00Z" });

describe("dashboard summary endpoint", () => {
  let server;
  let base;
  let queries;
  before(async () => {
    queries = [];
    const pool = { query: async (sql, params) => {
      queries.push({ sql, params });
      return { rows: [{ active_users: "2", active_doors: "1", active_permissions: "3", records: "4", granted: "2", denied: "2" }] };
    } };
    const authService = { authenticate: async (token) => ({
      claims: { role: token === "member" ? "member" : "admin", client: token === "mobile" ? "mobile" : "dashboard" },
      user: {},
    }) };
    const handler = createAdminRoutes({ authService, pool });
    server = createServer(async (req, res) => {
      if (!await handler(req, res)) res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}/api/v1/dashboard/summary`;
  });
  after(() => server.close());

  test("requires a dashboard administrator before querying", async () => {
    assert.equal((await fetch(`${base}?${range}`)).status, 401);
    assert.equal((await fetch(`${base}?${range}`, { headers: { authorization: "Bearer member" } })).status, 403);
    assert.equal((await fetch(`${base}?${range}`, { headers: { authorization: "Bearer mobile" } })).status, 403);
    assert.equal(queries.length, 0);
  });

  test("validates the range and returns numeric counts", async () => {
    const headers = { authorization: "Bearer admin" };
    for (const bad of ["", "from=2026-02-30T00:00:00Z&to=2026-03-01T00:00:00Z",
      "from=2026-03-09T00:00:00Z&to=2026-03-08T00:00:00Z",
      "from=2026-03-08T00:00:00Z&to=2026-03-11T00:00:00Z"]) {
      assert.equal((await fetch(`${base}?${bad}`, { headers })).status, 400);
    }
    assert.equal(queries.length, 0);
    const response = await fetch(`${base}?${range}`, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { activeUsers: 2, activeDoors: 1, activePermissions: 3, records: 4, granted: 2, denied: 2 });
    assert.deepEqual(queries[0].params, [range.get("from"), range.get("to")]);
  });
});

describe("dashboard counts (PostgreSQL)", { skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set" }, () => {
  let pool;
  let client;
  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(`
      CREATE TEMP TABLE users (account_status text);
      CREATE TEMP TABLE doors (door_status text);
      CREATE TEMP TABLE access_grants (grant_status text, valid_from timestamptz, valid_until timestamptz);
      CREATE TEMP TABLE access_events (decision text, occurred_at_device timestamptz);
      CREATE TEMP TABLE access_decisions (decision text, evaluated_at timestamptz);
      INSERT INTO users VALUES ('active'), ('active'), ('disabled');
      INSERT INTO doors VALUES ('active'), ('maintenance'), ('disabled');
      INSERT INTO access_grants VALUES
        ('active', now() - interval '1 day', NULL),
        ('active', now() - interval '1 day', now() + interval '1 day'),
        ('active', now(), NULL),
        ('active', now() - interval '1 day', now()),
        ('active', now() + interval '1 day', NULL),
        ('active', now() - interval '2 days', now() - interval '1 day'),
        ('revoked', now() - interval '1 day', NULL),
        ('expired', now() - interval '1 day', NULL);
      INSERT INTO access_events VALUES
        ('granted', '2026-03-08T00:00:00Z'), ('denied', '2026-03-08T12:00:00Z'),
        ('denied', '2026-03-09T00:00:00Z');
      INSERT INTO access_decisions VALUES
        ('granted', '2026-03-08T12:00:00Z'), ('denied', '2026-03-07T23:59:59Z');
    `);
  });
  after(async () => {
    if (client) {
      await client.query("ROLLBACK");
      client.release();
    }
    await pool?.end();
  });
  test("counts both sources within the half-open interval and valid active grants only", async () => {
    const { body } = await createDashboardHandlers({ pool: client }).list({ query: range });
    assert.deepEqual(body, { activeUsers: 2, activeDoors: 1, activePermissions: 3, records: 3, granted: 2, denied: 1 });
    const empty = new URLSearchParams({ from: "2026-03-10T00:00:00Z", to: "2026-03-11T00:00:00Z" });
    assert.deepEqual((await createDashboardHandlers({ pool: client }).list({ query: empty })).body,
      { activeUsers: 2, activeDoors: 1, activePermissions: 3, records: 0, granted: 0, denied: 0 });
  });
});
