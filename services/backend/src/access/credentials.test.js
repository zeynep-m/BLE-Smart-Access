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

  test("optional requestId (SW-T40) must be a UUID and is kept in lower case", () => {
    const id = randomUUID();
    assert.equal(validateCredentialRequest({ doorId: 7, deviceChallenge: "q3Jx0b9mT2eYvC1kZf4w8A", requestId: id.toUpperCase() }).requestId, id);
    assert.equal("requestId" in validateCredentialRequest({ doorId: 7, deviceChallenge: "q3Jx0b9mT2eYvC1kZf4w8A" }), false);
    for (const requestId of ["x", 7, null, ""]) {
      assert.throws(() => validateCredentialRequest({ doorId: 7, deviceChallenge: "q3Jx0b9mT2eYvC1kZf4w8A", requestId }),
        (e) => e.status === 400 && e.details[0].field === "requestId");
    }
  });
});

// Stand-in for POST /internal/v1/access/check: GRANTED when the context has an active user, an active door
// with a device, an active grant and no outstanding credential. The credential has the real 80-byte layout
// (contracts/credentials) with a random tag; `state.tamper` changes one field of a GRANTED reply, and
// `state.duringCheck` runs while CE is "deciding".
function fakeCe() {
  const state = { mode: "normal", requests: [], tamper: null, duringCheck: null };
  return {
    state,
    async checkAccess(req) {
      state.requests.push(req);
      if (state.mode === "down") throw new CeError(500, null);
      if (state.duringCheck) {
        const hook = state.duringCheck;
        state.duringCheck = null;
        await hook(req);
      }
      const now = new Date();
      const deny = (reason) => ({ decision: "DENIED", reason_code: reason, evaluated_at: now.toISOString(), detail: "test" });
      if (!/^[0-9a-f-]{36}$/.test(req.doorId)) return deny("INVALID_REQUEST"); // like the real engine
      const { user, door, grants, outstanding_credential: out } = req.context;
      if (!user) return deny("USER_UNKNOWN");
      if (user.account_status !== "active") return deny("USER_INACTIVE");
      if (!door || door.door_status !== "active" || door.device_status !== "active") return deny("DOOR_UNKNOWN");
      const live = grants.filter((g) => g.grant_status === "active");
      if (!live.length) return deny("NO_PERMISSION");
      if (state.mode !== "race" && out && Date.parse(out.expires_at) > now) return deny("OUTSTANDING_CREDENTIAL");
      const nonce = randomBytes(16);
      const hex = nonce.toString("hex");
      const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      const issued = new Date(Math.floor(now.getTime() / 1000) * 1000);
      const expires = new Date(issued.getTime() + 60_000);
      const challengeBytes = Buffer.from(req.deviceChallenge, "base64url");
      const raw = Buffer.alloc(80);
      raw[0] = 1;
      raw.writeUInt32BE(user.ble_id, 2);
      raw.writeUInt32BE(door.ble_id, 6);
      challengeBytes.copy(raw, 10);
      nonce.copy(raw, 26);
      raw.writeUInt32BE(issued.getTime() / 1000, 42);
      raw.writeUInt16BE(60, 46);
      randomBytes(32).copy(raw, 48);
      const reply = {
        decision: "GRANTED", reason_code: "OK", evaluated_at: now.toISOString(),
        credential: {
          credential_id: hex, door_id: door.door_id, issued_at: issued.toISOString(), expires_at: expires.toISOString(),
          blob: state.mode === "bad-blob" ? "short" : raw.toString("base64url"),
        },
        matched_grant_id: live[0].grant_id,
        issuance: {
          credential_id: uuid, user_id: user.user_id, door_id: door.door_id, device_id: door.device_id,
          challenge_digest: createHash("sha256").update(challengeBytes).digest("hex"),
          issued_at: issued.toISOString(), expires_at: expires.toISOString(), policy_version: door.policy_version, key_id: "ce-door-key/v1",
        },
      };
      if (state.tamper) state.tamper(reply, raw);
      return reply;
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
    ce.state.tamper = null;
    ce.state.duringCheck = null;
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
      credential_status: "issued", digest: createHash("sha256").update(Buffer.from(c, "base64url")).digest("hex"), key_id: "ce-door-key/v1", v: 3,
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

  // Review of PR #61: a bleId that matches no door must give DOOR_UNKNOWN, not INVALID_REQUEST.
  test("an unknown door bleId goes to CE as the nil UUID with door null: DOOR_UNKNOWN", async () => {
    const res = await ask({ doorId: 4_294_967_295, deviceChallenge: challenge() });
    assert.deepEqual([res.status, res.body.reasonCode], [403, "DOOR_UNKNOWN"]);
    const sent = ce.state.requests.at(-1);
    assert.equal(sent.doorId, "00000000-0000-0000-0000-000000000000");
    assert.equal(sent.context.door, null);
  });

  // Review of PR #61: every field of a GRANTED reply must match the request before it is stored or sent.
  test("a GRANTED reply that does not match the request gives 503 and stores nothing", async () => {
    await clearIssued();
    const reblob = (reply, raw, edit) => {
      edit(raw);
      reply.credential.blob = raw.toString("base64url");
    };
    const shift = (t, ms) => new Date(Date.parse(t) + ms).toISOString();
    const cases = {
      "credential for another door": (r) => { r.credential.door_id = randomUUID(); },
      "issuance for another user": (r) => { r.issuance.user_id = strangerId; },
      "issuance for another device": (r) => { r.issuance.device_id = randomUUID(); },
      "another policy version": (r) => { r.issuance.policy_version += 1; },
      "unknown matched grant": (r) => { r.matched_grant_id = randomUUID(); },
      "empty key id": (r) => { r.issuance.key_id = ""; },
      "digest of another challenge": (r) => { r.issuance.challenge_digest = createHash("sha256").update(randomBytes(16)).digest("hex"); },
      "issuance id differs from credential id": (r) => { r.issuance.credential_id = randomUUID(); },
      "blob carries another challenge": (r, raw) => reblob(r, raw, (b) => randomBytes(16).copy(b, 10)),
      "blob carries another user": (r, raw) => reblob(r, raw, (b) => b.writeUInt32BE(b.readUInt32BE(2) + 1, 2)),
      "blob carries another door": (r, raw) => reblob(r, raw, (b) => b.writeUInt32BE(b.readUInt32BE(6) + 1, 6)),
      "blob carries another nonce": (r, raw) => reblob(r, raw, (b) => randomBytes(16).copy(b, 26)),
      "blob version 2": (r, raw) => reblob(r, raw, (b) => { b[0] = 2; }),
      "blob ttl of a day": (r, raw) => reblob(r, raw, (b) => b.writeUInt16BE(65_535, 46)),
      "issued_at not a time": (r) => { r.issuance.issued_at = "yesterday"; },
      "time without offset": (r) => { r.credential.expires_at = r.credential.expires_at.replace("Z", ""); },
      "credential and issuance times differ": (r) => { r.credential.expires_at = shift(r.credential.expires_at, 1000); },
      "lifetime of an hour": (r) => {
        r.credential.expires_at = shift(r.credential.issued_at, 3_600_000);
        r.issuance.expires_at = r.credential.expires_at;
      },
      "expires before issued": (r) => {
        r.credential.expires_at = shift(r.credential.issued_at, -1000);
        r.issuance.expires_at = r.credential.expires_at;
      },
      // Second review of #61: expiry already in the past, and blob TTL / issuedAt against the returned times.
      "expired a second ago (issued 61 s ago, inside the clock skew)": (r, raw) => {
        for (const o of [r.credential, r.issuance]) {
          o.issued_at = shift(o.issued_at, -61_000);
          o.expires_at = shift(o.expires_at, -61_000);
        }
        reblob(r, raw, (b) => b.writeUInt32BE(Math.floor(Date.parse(r.issuance.issued_at) / 1000), 42));
      },
      "blob ttl 30 s, times say 60 s": (r, raw) => reblob(r, raw, (b) => b.writeUInt16BE(30, 46)),
      "times say 90 s, blob ttl 60 s": (r) => {
        r.credential.expires_at = shift(r.credential.expires_at, 30_000);
        r.issuance.expires_at = r.credential.expires_at;
      },
      "blob issuedAt one second later than issued_at": (r, raw) => reblob(r, raw, (b) => b.writeUInt32BE(b.readUInt32BE(42) + 1, 42)),
      "issued ten minutes ago": (r, raw) => {
        for (const o of [r.credential, r.issuance]) {
          o.issued_at = shift(o.issued_at, -600_000);
          o.expires_at = shift(o.expires_at, -600_000);
        }
        reblob(r, raw, (b) => b.writeUInt32BE(b.readUInt32BE(42) - 600, 42));
      },
    };
    for (const [name, tamper] of Object.entries(cases)) {
      ce.state.tamper = tamper;
      const res = await ask({ doorId, deviceChallenge: challenge() });
      assert.equal(res.status, 503, name);
    }
    const n = await pool.query("SELECT count(*)::int AS n FROM credential_issuances WHERE user_id = $1", [userId]);
    assert.equal(n.rows[0].n, 0);
    // The untouched reply is still accepted.
    ce.state.tamper = null;
    assert.equal((await ask({ doorId, deviceChallenge: challenge() })).status, 201);
    await clearIssued();
  });

  // Review of PR #61: revocation while CE is deciding. The backend locks the user, grant, door and device and
  // checks them before storing; a change means CE is asked again with the new context.
  describe("revocation while CE decides", () => {
    const revoke = (db) =>
      db.query("UPDATE access_grants SET grant_status = 'revoked', revoked_at = now() WHERE user_id = $1 AND door_id = $2", [userId, doorId])
        .then(() => db.query("UPDATE door_devices SET policy_version = policy_version + 1 WHERE device_id = $1", [deviceId]));
    const restore = async () => {
      await pool.query("DELETE FROM access_grants WHERE user_id = $1 AND door_id = $2", [userId, doorId]);
      await pool.query(
        `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id)
         VALUES ($1, $2, $3, 'member', now() - interval '1 day', $4)`,
        [randomUUID(), userId, doorId, adminId],
      );
      await pool.query("UPDATE users SET account_status = 'active', updated_at = now() WHERE user_id = $1", [userId]);
      await clearIssued();
    };
    const issuedCount = () =>
      pool.query("SELECT count(*)::int AS n FROM credential_issuances WHERE user_id = $1", [userId]).then((r) => r.rows[0].n);
    const lastDecision = () =>
      pool.query("SELECT decision, reason_code FROM access_decisions WHERE user_id = $1 ORDER BY decision_seq DESC LIMIT 1", [userId])
        .then((r) => r.rows[0]);

    test("grant revoked after the context was read: no credential, CE asked again, NO_PERMISSION", async () => {
      try {
        const before = ce.state.requests.length;
        ce.state.duringCheck = () => revoke(pool);
        const res = await ask({ doorId, deviceChallenge: challenge() });
        assert.deepEqual([res.status, res.body.reasonCode], [403, "NO_PERMISSION"]);
        assert.equal(ce.state.requests.length - before, 2, "second decision with the new context");
        assert.equal(await issuedCount(), 0);
        assert.deepEqual(await lastDecision(), { decision: "denied", reason_code: "NO_PERMISSION" });
      } finally {
        await restore();
      }
    });

    test("user disabled while CE decides: USER_INACTIVE", async () => {
      try {
        ce.state.duringCheck = () =>
          pool.query("UPDATE users SET account_status = 'disabled', updated_at = now() WHERE user_id = $1", [userId]);
        const res = await ask({ doorId, deviceChallenge: challenge() });
        assert.deepEqual([res.status, res.body.reasonCode], [403, "USER_INACTIVE"]);
        assert.equal(await issuedCount(), 0);
      } finally {
        await restore();
      }
    });

    test("a revoke transaction still open: issuance waits for it, then is denied", async () => {
      const admin = await pool.connect();
      try {
        await admin.query("BEGIN");
        await revoke(admin); // not committed yet: the request reads the old context and CE grants
        let settled = false;
        const pending = ask({ doorId, deviceChallenge: challenge() }).then((r) => {
          settled = true;
          return r;
        });
        await new Promise((r) => setTimeout(r, 400));
        assert.equal(settled, false, "the issuance waits on the grant row lock");
        await admin.query("COMMIT");
        const res = await pending;
        assert.deepEqual([res.status, res.body.reasonCode], [403, "NO_PERMISSION"]);
        assert.equal(await issuedCount(), 0);
      } finally {
        await admin.query("ROLLBACK").catch(() => {});
        admin.release();
        await restore();
      }
    });
  });

  // SW-T40: the app retries a lost or timed-out issuance with the same requestId.
  describe("retry with the same requestId", () => {
    const issuedRows = () =>
      pool.query("SELECT credential_id, credential_status FROM credential_issuances WHERE user_id = $1", [userId]).then((r) => r.rows);
    const grantedCount = () =>
      pool.query("SELECT count(*)::int AS n FROM access_decisions WHERE user_id = $1 AND decision = 'granted'", [userId]).then((r) => r.rows[0].n);

    test("returns the same credential again: CE asked once, one issuance, one decision", async () => {
      await clearIssued();
      const body = { doorId: doorBle, deviceChallenge: challenge(), requestId: randomUUID() };
      const asked = ce.state.requests.length;
      const granted = await grantedCount();
      const first = await ask(body);
      const again = await ask({ ...body, requestId: body.requestId.toUpperCase() });
      assert.equal(first.status, 201);
      assert.deepEqual([again.status, again.body], [201, first.body]);
      assert.equal(ce.state.requests.length, asked + 1);
      assert.equal((await issuedRows()).length, 1);
      assert.equal(await grantedCount(), granted + 1);
    });

    test("another requestId, challenge or door is a new request: OUTSTANDING_CREDENTIAL as before", async () => {
      await clearIssued();
      const body = { doorId: doorBle, deviceChallenge: challenge(), requestId: randomUUID() };
      assert.equal((await ask(body)).status, 201);
      for (const other of [{ requestId: randomUUID() }, { deviceChallenge: challenge() }, { doorId }, { requestId: undefined }]) {
        const res = await ask({ ...body, ...other });
        assert.deepEqual([res.status, res.body.reasonCode], [403, "OUTSTANDING_CREDENTIAL"], JSON.stringify(other));
      }
      assert.equal((await ask(body)).status, 201, "the original retry still works");
    });

    test("parallel retries share one decision", async () => {
      await clearIssued();
      const body = { doorId, deviceChallenge: challenge(), requestId: randomUUID() };
      const asked = ce.state.requests.length;
      const [a, b] = await Promise.all([ask(body), ask(body)]);
      assert.deepEqual([a.status, b.status], [201, 201]);
      assert.equal(a.body.credential.credentialId, b.body.credential.credentialId);
      assert.equal(ce.state.requests.length, asked + 1);
    });

    test("a credential revoked or expired since is never handed out again; CE decides anew", async () => {
      await clearIssued();
      const body = { doorId, deviceChallenge: challenge(), requestId: randomUUID() };
      const first = await ask(body);
      await pool.query("UPDATE credential_issuances SET credential_status = 'revoked' WHERE user_id = $1", [userId]);
      const asked = ce.state.requests.length;
      const again = await ask(body);
      assert.equal(ce.state.requests.length, asked + 1, "CE was asked");
      assert.equal(again.status, 201);
      assert.notEqual(again.body.credential.credentialId, first.body.credential.credentialId);

      await pool.query(
        "UPDATE credential_issuances SET issued_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' WHERE user_id = $1",
        [userId],
      );
      const third = await ask(body);
      assert.equal(third.status, 201);
      assert.notEqual(third.body.credential.credentialId, again.body.credential.credentialId);
      await clearIssued();
    });

    test("a denial is not remembered: the retry asks CE again", async () => {
      const body = { doorId, deviceChallenge: challenge(), requestId: randomUUID() };
      const asked = ce.state.requests.length;
      const res = await ask(body, { as: `mobile:${strangerId}` });
      assert.equal(res.body.reasonCode, "NO_PERMISSION");
      await ask(body, { as: `mobile:${strangerId}` });
      assert.equal(ce.state.requests.length, asked + 2);
    });

    test("the requestId of another user never returns this user's credential", async () => {
      await clearIssued();
      const body = { doorId, deviceChallenge: challenge(), requestId: randomUUID() };
      const mine = await ask(body);
      const theirs = await ask(body, { as: `mobile:${strangerId}` });
      assert.equal(mine.status, 201);
      assert.deepEqual([theirs.status, theirs.body.reasonCode], [403, "NO_PERMISSION"]);
      await clearIssued();
    });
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
