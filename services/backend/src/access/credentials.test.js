// SW-T13 POST /api/v1/access/credentials. Input checks run always; the route tests need PostgreSQL
// (TEST_DATABASE_URL, migrations up to 0010). The CE policy engine is a stand-in that follows
// contracts/api/ce-security-internal.md; credentials.ce.test.js runs the same flow against the real service.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { ApiError } from "../auth/errors.js";
import { CeError } from "../ce/client.js";
import { createCredentialRoutes, validateCredentialRequest } from "./credentials.js";

const url = process.env.TEST_DATABASE_URL;
const challenge = () => randomBytes(16).toString("base64url");

describe("credential request input", () => {
  test("door UUID or bleId, 22-char challenge, optional rssi and clientTimestamp", () => {
    const id = randomUUID();
    assert.deepEqual(validateCredentialRequest({ doorId: id, deviceChallenge: "q3Jx0b9mT2eYvC1kZf4w8A" }),
      { door: { uuid: id }, challenge: "q3Jx0b9mT2eYvC1kZf4w8A", rssi: null });
    assert.deepEqual(validateCredentialRequest({ doorId: 7, deviceChallenge: "q3Jx0b9mT2eYvC1kZf4w8A", rssi: -60 }).door, { bleId: 7 });
  });

  test("every bad field is reported", () => {
    assert.throws(
      () => validateCredentialRequest({ doorId: "x", deviceChallenge: "short", rssi: 5.5, clientTimestamp: "no", extra: 1 }),
      (e) => e.status === 400 && e.details.map((d) => d.field).sort().join() === "clientTimestamp,deviceChallenge,doorId,extra,rssi",
    );
    assert.throws(() => validateCredentialRequest({ doorId: 0, deviceChallenge: "q3Jx0b9mT2eYvC1kZf4w8A" }), { status: 400 });
  });
});

// Stand-in for POST /internal/v1/access/check: GRANTED when the context has an active user, an active door
// with a device, an active grant and no outstanding credential.
function fakeCe() {
  const state = { mode: "normal", requests: [] };
  return {
    state,
    async checkAccess(req) {
      state.requests.push(req);
      if (state.mode === "down") throw new CeError(500, null);
      const now = new Date();
      const deny = (reason) => ({ decision: "DENIED", reason_code: reason, evaluated_at: now.toISOString(), detail: "test" });
      const { user, door, grants, outstanding_credential: out } = req.context;
      if (!user) return deny("USER_UNKNOWN");
      if (user.account_status !== "active") return deny("USER_INACTIVE");
      if (!door || door.door_status !== "active" || door.device_status !== "active") return deny("DOOR_UNKNOWN");
      if (!grants.some((g) => g.grant_status === "active")) return deny("NO_PERMISSION");
      if (state.mode !== "race" && out && Date.parse(out.expires_at) > now) return deny("OUTSTANDING_CREDENTIAL");
      const nonce = randomBytes(16);
      const hex = nonce.toString("hex");
      const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      const expires = new Date(now.getTime() + 60_000);
      const blob = state.mode === "bad-blob" ? "short" : randomBytes(80).toString("base64url");
      return {
        decision: "GRANTED", reason_code: "OK", evaluated_at: now.toISOString(),
        credential: { credential_id: hex, door_id: door.door_id, issued_at: now.toISOString(), expires_at: expires.toISOString(), blob },
        matched_grant_id: grants[0].grant_id,
        issuance: {
          credential_id: uuid, user_id: user.user_id, door_id: door.door_id, device_id: door.device_id,
          challenge_digest: createHash("sha256").update(req.deviceChallenge).digest("hex"),
          issued_at: now.toISOString(), expires_at: expires.toISOString(), policy_version: door.policy_version, key_id: "ce-door-key/v1",
        },
      };
    },
  };
}

describe("POST /api/v1/access/credentials (PostgreSQL)", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  let pool;
  let server;
  let baseUrl;
  let doorBle;
  const ce = fakeCe();
  const tag = randomUUID().slice(0, 8);
  const adminId = randomUUID();
  const userId = randomUUID();
  const strangerId = randomUUID();
  const limitedId = randomUUID(); // not in the database
  const doorId = randomUUID();
  const deviceId = randomUUID();
  // Tokens are not under test here: "<client>:<userId>" stands for a verified access token.
  const authService = {
    async authenticate(token) {
      const [client, id] = token.split(":");
      return { claims: { client, sub: id }, user: { id } };
    },
  };
  let limited = 0;
  const ask = (body, { as = `mobile:${userId}` } = {}) =>
    fetch(`${baseUrl}/api/v1/access/credentials`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(as ? { authorization: `Bearer ${as}` } : {}) },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  const decisions = () =>
    pool.query("SELECT decision, reason_code, credential_id, client_rssi FROM access_decisions WHERE door_id = $1 OR user_id = ANY($2) ORDER BY decision_seq", [doorId, [userId, strangerId]]).then((r) => r.rows);
  const clearIssued = () => pool.query("DELETE FROM credential_issuances WHERE user_id = ANY($1)", [[userId, strangerId]]);

  before(async () => {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
    await pool.query(
      `INSERT INTO users (user_id, email, email_normalized, system_role) VALUES
       ($1, $4, $4, 'admin'), ($2, $5, $5, 'member'), ($3, $6, $6, 'member')`,
      [adminId, userId, strangerId, `cr-admin-${tag}@example.com`, `cr-user-${tag}@example.com`, `cr-other-${tag}@example.com`],
    );
    const door = await pool.query("INSERT INTO doors (door_id, display_name) VALUES ($1, $2) RETURNING ble_id", [doorId, `Cred door ${tag}`]);
    doorBle = Number(door.rows[0].ble_id);
    await pool.query(
      "INSERT INTO door_devices (device_id, door_id, device_ref, device_status, policy_version) VALUES ($1, $2, $3, 'active', 3)",
      [deviceId, doorId, `CR-${tag}`],
    );
    await pool.query(
      `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id)
       VALUES ($1, $2, $3, 'member', now() - interval '1 day', $4)`,
      [randomUUID(), userId, doorId, adminId],
    );
    const handle = createCredentialRoutes({
      pool, authService, ce, log: { error: (m) => process.env.DEBUG_CRED && console.error(m) },
      limit: (id) => {
        if (id !== limitedId) return;
        limited += 1;
        if (limited > 2) throw new ApiError(429, "RATE_LIMITED", "Too many credential requests");
      },
    });
    server = createServer(async (request, response) => {
      if (!(await handle(request, response))) response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
  });

  beforeEach(() => {
    ce.state.mode = "normal";
  });

  after(async () => {
    await pool.query("DELETE FROM access_decisions WHERE door_id = $1 OR user_id = ANY($2)", [doorId, [userId, strangerId, adminId]]);
    await clearIssued();
    await pool.query("DELETE FROM access_grants WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM door_devices WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM doors WHERE door_id = $1", [doorId]);
    await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[adminId, userId, strangerId]]);
    server.close();
    await pool.end();
  });

  test("needs a mobile token; a dashboard session cannot get a door credential", async () => {
    assert.equal((await ask({ doorId, deviceChallenge: challenge() }, { as: null })).status, 401);
    assert.equal((await ask({ doorId, deviceChallenge: challenge() }, { as: `dashboard:${adminId}` })).status, 403);
    assert.equal((await ask({ doorId: "nope", deviceChallenge: "x" })).status, 400);
    assert.equal(ce.state.requests.length, 0, "nothing reaches CE");
  });

  test("granted: CE gets the context from the database, the issuance is stored, the app gets the credential", async () => {
    const c = challenge();
    const res = await ask({ doorId, deviceChallenge: c, rssi: -61 });
    assert.equal(res.status, 201);
    assert.equal(res.body.decision, "GRANTED");
    assert.equal(res.body.reasonCode, "OK");
    assert.match(res.body.credential.credentialId, /^[0-9a-f]{32}$/);
    assert.equal(res.body.credential.doorId, doorId);
    assert.match(res.body.credential.blob, /^[A-Za-z0-9_-]{107}$/);

    const sent = ce.state.requests.at(-1);
    assert.equal(sent.userId, userId, "user from the token, never from the body");
    assert.equal(sent.deviceChallenge, c);
    assert.equal(sent.context.user.ble_id > 0, true);
    assert.deepEqual({ ...sent.context.door, ble_id: undefined }, {
      door_id: doorId, ble_id: undefined, door_status: "active", device_id: deviceId, device_status: "active", policy_version: 3,
    });
    assert.equal(sent.context.grants.length, 1);
    assert.deepEqual(sent.context.grants[0].schedule_rule, {});
    assert.equal(sent.context.outstanding_credential, null);

    const issued = await pool.query(
      "SELECT credential_status, encode(challenge_digest, 'hex') AS digest, key_id, policy_version::int AS v FROM credential_issuances WHERE user_id = $1",
      [userId],
    );
    assert.deepEqual(issued.rows, [{
      credential_status: "issued", digest: createHash("sha256").update(c).digest("hex"), key_id: "ce-door-key/v1", v: 3,
    }]);
    const rows = await decisions();
    assert.deepEqual(rows.map((r) => [r.decision, r.reason_code, r.client_rssi]), [["granted", "OK", -61]]);
    assert.equal(rows[0].credential_id.replaceAll("-", ""), res.body.credential.credentialId);
  });

  test("a second request while the credential is valid is OUTSTANDING_CREDENTIAL (403), and recorded", async () => {
    const res = await ask({ doorId: doorBle, deviceChallenge: challenge() });
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, {
      decision: "DENIED", reasonCode: "OUTSTANDING_CREDENTIAL", message: "A door key was issued a moment ago. Use it or wait a minute.",
    });
    assert.ok(ce.state.requests.at(-1).context.outstanding_credential, "CE saw the outstanding credential");
  });

  test("even if CE grants twice (parallel requests), the database keeps one issued credential per user", async () => {
    ce.state.mode = "race";
    const res = await ask({ doorId, deviceChallenge: challenge() });
    assert.equal(res.status, 403);
    assert.equal(res.body.reasonCode, "OUTSTANDING_CREDENTIAL");
    const n = await pool.query("SELECT count(*)::int AS n FROM credential_issuances WHERE user_id = $1", [userId]);
    assert.equal(n.rows[0].n, 1);
  });

  test("an expired credential no longer blocks a new one; it is marked expired", async () => {
    await pool.query(
      "UPDATE credential_issuances SET issued_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' WHERE user_id = $1",
      [userId],
    );
    const res = await ask({ doorId, deviceChallenge: challenge() });
    assert.equal(res.status, 201);
    const rows = await pool.query("SELECT credential_status FROM credential_issuances WHERE user_id = $1 ORDER BY issued_at", [userId]);
    assert.deepEqual(rows.rows.map((r) => r.credential_status), ["expired", "issued"]);
    await clearIssued();
  });

  test("denials pass CE's reason through and are recorded: no permission, unknown door", async () => {
    const noGrant = await ask({ doorId, deviceChallenge: challenge() }, { as: `mobile:${strangerId}` });
    assert.equal(noGrant.status, 403);
    assert.equal(noGrant.body.reasonCode, "NO_PERMISSION");
    const unknown = await ask({ doorId: randomUUID(), deviceChallenge: challenge() });
    assert.equal(unknown.status, 403);
    assert.equal(unknown.body.reasonCode, "DOOR_UNKNOWN");
    assert.equal(ce.state.requests.at(-1).context.door, null);
    const rows = await pool.query(
      "SELECT reason_code, door_id FROM access_decisions WHERE user_id = ANY($1) AND decision = 'denied' ORDER BY decision_seq",
      [[userId, strangerId]],
    );
    assert.deepEqual(rows.rows.slice(-2).map((r) => [r.reason_code, r.door_id]), [["NO_PERMISSION", doorId], ["DOOR_UNKNOWN", null]]);
  });

  test("CE down or a malformed GRANTED gives 503 and stores no credential", async () => {
    await clearIssued();
    for (const mode of ["down", "bad-blob"]) {
      ce.state.mode = mode;
      const res = await ask({ doorId, deviceChallenge: challenge() });
      assert.equal(res.status, 503, mode);
      assert.equal(res.body.error.code, "SERVICE_UNAVAILABLE");
    }
    const n = await pool.query("SELECT count(*)::int AS n FROM credential_issuances WHERE user_id = $1", [userId]);
    assert.equal(n.rows[0].n, 0);
  });

  test("requests are rate limited per user (429)", async () => {
    const statuses = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await ask({ doorId, deviceChallenge: challenge() }, { as: `mobile:${limitedId}` })).status);
    assert.equal(statuses.at(-1), 429);
  });
});

describe("credential request rate limiter", () => {
  test("20 per minute per user", async () => {
    const { createRateLimiter } = await import("../assistant/assistant.js");
    const { REQUEST_LIMIT } = await import("./credentials.js");
    let now = 0;
    const check = createRateLimiter(REQUEST_LIMIT, "x", () => now);
    for (let i = 0; i < 20; i += 1) check("u");
    assert.throws(() => check("u"), (e) => e.status === 429);
    check("v");
    now = 60_001;
    check("u");
  });
});
