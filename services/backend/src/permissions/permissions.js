// Permissions = access_grants rows (SW-T10, SW-T4 /permissions).
// Schedule is stored in access_grants.schedule_rule as the contract's Schedule JSON; {} means 24/7.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { conflict, notFound, validationFailed } from "../auth/errors.js";
import { inTransaction, iso, params, writeAudit } from "../lib/db.js";
import { cursorTime, encodeCursor, isTimestamp, isUuid, readQuery, rejectUnknown } from "../lib/query.js";

const DAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];
const TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
// access_grants.access_role is required by SW-T3; the contract has no such field yet.
const DEFAULT_ACCESS_ROLE = "member";

// ---------- validation ----------

function validTimezone(name) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export function checkSchedule(schedule, details) {
  if (schedule === null) return;
  if (typeof schedule !== "object" || Array.isArray(schedule)) {
    details.push({ field: "schedule", issue: "must be an object or null" });
    return;
  }
  rejectUnknown(schedule, ["days", "startTime", "endTime", "timezone"], details);
  const { days, startTime, endTime, timezone } = schedule;
  if (!Array.isArray(days) || days.length === 0 || new Set(days).size !== days.length || days.some((d) => !DAYS.includes(d))) {
    details.push({ field: "schedule.days", issue: "must be a non-empty list of unique MON..SUN" });
  }
  if (typeof startTime !== "string" || !TIME.test(startTime)) details.push({ field: "schedule.startTime", issue: "must be HH:MM" });
  if (typeof endTime !== "string" || !TIME.test(endTime)) details.push({ field: "schedule.endTime", issue: "must be HH:MM" });
  // endTime before startTime is an overnight window (CE schedule.py); an empty window is not allowed.
  if (TIME.test(startTime ?? "") && TIME.test(endTime ?? "") && endTime === startTime) {
    details.push({ field: "schedule.endTime", issue: "must differ from startTime (omit schedule for 24/7)" });
  }
  if (timezone !== undefined && (typeof timezone !== "string" || !validTimezone(timezone))) {
    details.push({ field: "schedule.timezone", issue: "must be an IANA time zone like Europe/Istanbul" });
  }
}

function checkTimes(body, details, { allowNull }) {
  for (const field of ["validFrom", "validUntil"]) {
    if (!(field in body)) continue;
    if (body[field] === null && allowNull) continue;
    if (!isTimestamp(body[field])) details.push({ field, issue: "must be an RFC 3339 date-time" });
  }
}

export function validatePermissionCreate(body) {
  const details = [];
  rejectUnknown(body, ["userId", "doorId", "schedule", "validFrom", "validUntil"], details);
  if (!isUuid(body.userId)) details.push({ field: "userId", issue: "must be a UUID" });
  if (!isUuid(body.doorId)) details.push({ field: "doorId", issue: "must be a UUID" });
  if ("schedule" in body) checkSchedule(body.schedule, details);
  checkTimes(body, details, { allowNull: false });
  if (details.length) throw validationFailed(details);
  return body;
}

export function validatePermissionUpdate(body) {
  const details = [];
  rejectUnknown(body, ["schedule", "validFrom", "validUntil"], details);
  if (Object.keys(body).length === 0) details.push({ field: "body", issue: "must contain at least one field" });
  if ("schedule" in body) checkSchedule(body.schedule, details);
  checkTimes(body, details, { allowNull: true });
  if (details.length) throw validationFailed(details);
  return body;
}

// Review of PR #36: can the new rules refuse a time the old ones allowed? Later start, earlier (or a new) end,
// or a different schedule that is not 24/7. Then credentials issued under the old rules must be invalidated.
export function narrowsPermission(old, next) {
  const time = (value) => new Date(value).getTime();
  if (time(next.validFrom) > time(old.validFrom)) return true;
  if (next.validUntil != null && (old.validUntil == null || time(next.validUntil) < time(old.validUntil))) return true;
  const rule = (value) => value ?? {};
  return Object.keys(rule(next.scheduleRule)).length > 0 && !isDeepStrictEqual(rule(next.scheduleRule), rule(old.scheduleRule));
}

function checkWindow(validFrom, validUntil) {
  if (validUntil && new Date(validUntil) <= new Date(validFrom)) {
    throw validationFailed([{ field: "validUntil", issue: "must be later than validFrom" }]);
  }
}

// access_grants.schedule_rule holds the contract's Schedule exactly as the API received it, with no conversion:
// the CE policy engine (services/security/ce_security/policy/schedule.py, contracts/credentials/README.md) reads
// {"days":["MON",...],"startTime","endTime","timezone"?} and treats {} as 24/7. Any other shape fails closed there.
export const DEFAULT_TIMEZONE = "Europe/Istanbul";

export function toScheduleRule(schedule) {
  if (!schedule) return {};
  const rule = { days: [...schedule.days], startTime: schedule.startTime, endTime: schedule.endTime };
  if (schedule.timezone !== undefined) rule.timezone = schedule.timezone;
  return rule;
}

// {} (or a missing rule) is 24/7, shown as null. A stored rule is returned as it is; the contract's default
// time zone is filled in for display only, never written back.
export function fromScheduleRule(rule) {
  if (!rule || typeof rule !== "object" || Array.isArray(rule) || Object.keys(rule).length === 0) return null;
  return { ...rule, timezone: rule.timezone ?? DEFAULT_TIMEZONE };
}

// ---------- database ----------

const COLUMNS = `grant_id, user_id, door_id, schedule_rule, valid_from, valid_until, created_at,
  granted_by_user_id, grant_status`;
const SELECT = `SELECT ${COLUMNS} FROM access_grants`;
const LIST_SELECT = `SELECT ${COLUMNS}, ${cursorTime("created_at")} AS cursor_time FROM access_grants`;

export function toApiPermission(row) {
  return {
    id: row.grant_id,
    userId: row.user_id,
    doorId: row.door_id,
    schedule: fromScheduleRule(row.schedule_rule),
    validFrom: iso(row.valid_from),
    validUntil: iso(row.valid_until),
    createdAt: iso(row.created_at),
    createdBy: row.granted_by_user_id,
  };
}

async function findPermission(db, id, { lock = false } = {}) {
  const { rows } = await db.query(
    `${SELECT} WHERE grant_id = $1 AND grant_status <> 'revoked'${lock ? " FOR UPDATE" : ""}`,
    [id],
  );
  if (!rows[0]) throw notFound("Permission not found");
  return rows[0];
}

// Open credentials of this user for this door are revoked, and the door gets a new revocation-list version so
// it picks up the change at its next sync (contracts/credentials). Used by revoke and by a narrowing update.
async function invalidateCredentials(client, grant) {
  await client.query(
    `UPDATE credential_issuances SET credential_status = 'revoked'
     WHERE user_id = $1 AND door_id = $2 AND credential_status = 'issued'`,
    [grant.user_id, grant.door_id],
  );
  await client.query(
    "UPDATE door_devices SET policy_version = policy_version + 1 WHERE door_id = $1 AND device_status = 'active'",
    [grant.door_id],
  );
}

const audit = (client, actor, action, id, details) =>
  writeAudit(client, { actorUserId: actor.id, action, entityType: "permission", entityId: id, details });

export function createPermissionHandlers({ pool }) {
  return {
    // Revoked grants are hidden. active=true: valid right now (schedule is checked by CE at issuance).
    async list({ query }) {
      const q = readQuery(query, { userId: "uuid", doorId: "uuid", active: "boolean" });
      const p = params();
      const where = ["grant_status <> 'revoked'"];
      if (q.cursor) where.push(`(created_at, grant_id) < (${p.add(q.cursor.time)}::timestamptz, ${p.add(q.cursor.id)}::uuid)`);
      if (q.userId) where.push(`user_id = ${p.add(q.userId)}`);
      if (q.doorId) where.push(`door_id = ${p.add(q.doorId)}`);
      const nowActive = "(grant_status = 'active' AND valid_from <= now() AND (valid_until IS NULL OR valid_until > now()))";
      if (q.active === true) where.push(nowActive);
      if (q.active === false) where.push(`NOT ${nowActive}`);
      const { rows } = await pool.query(
        `${LIST_SELECT} WHERE ${where.join(" AND ")} ORDER BY created_at DESC, grant_id DESC LIMIT ${p.add(q.limit + 1)}`,
        p.values,
      );
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      return {
        body: {
          data: page.map(toApiPermission),
          page: { limit: q.limit, nextCursor: rows.length > q.limit ? encodeCursor(last.cursor_time, last.grant_id) : null },
        },
      };
    },

    async get({ id }) {
      return { body: toApiPermission(await findPermission(pool, id)) };
    },

    async create({ body, actor }) {
      const input = validatePermissionCreate(body);
      const validFrom = input.validFrom ?? new Date().toISOString();
      checkWindow(validFrom, input.validUntil);
      const id = randomUUID();
      const row = await inTransaction(pool, async (client) => {
        const { rows: users } = await client.query("SELECT account_status FROM users WHERE user_id = $1", [input.userId]);
        if (!users[0]) throw notFound("User not found");
        const { rows: doors } = await client.query("SELECT door_status FROM doors WHERE door_id = $1", [input.doorId]);
        if (!doors[0]) throw notFound("Door not found");
        if (users[0].account_status !== "active") throw conflict("User is disabled");
        if (doors[0].door_status === "disabled") throw conflict("Door is disabled");
        // Lock the user's grants so two admins cannot add the same permission at once.
        await client.query("SELECT 1 FROM users WHERE user_id = $1 FOR UPDATE", [input.userId]);
        const { rows: existing } = await client.query(
          `SELECT 1 FROM access_grants WHERE user_id = $1 AND door_id = $2 AND grant_status = 'active'
             AND (valid_until IS NULL OR valid_until > now())`,
          [input.userId, input.doorId],
        );
        if (existing[0]) throw conflict("This user already has an active permission for this door");
        await client.query(
          `INSERT INTO access_grants (grant_id, user_id, door_id, access_role, grant_status, valid_from, valid_until,
             schedule_rule, granted_by_user_id)
           VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, $8)`,
          [id, input.userId, input.doorId, DEFAULT_ACCESS_ROLE, validFrom, input.validUntil ?? null,
            JSON.stringify(toScheduleRule(input.schedule)), actor.id],
        );
        await audit(client, actor, "permission.create", id, { userId: input.userId, doorId: input.doorId });
        return findPermission(client, id);
      });
      return { status: 201, body: toApiPermission(row), headers: { location: `/api/v1/permissions/${id}` } };
    },

    async update({ id, body, actor }) {
      const changes = validatePermissionUpdate(body);
      const row = await inTransaction(pool, async (client) => {
        const current = await findPermission(client, id, { lock: true });
        const validFrom = "validFrom" in changes ? changes.validFrom ?? new Date().toISOString() : current.valid_from;
        const validUntil = "validUntil" in changes ? changes.validUntil : current.valid_until;
        checkWindow(validFrom, validUntil);
        const scheduleRule = "schedule" in changes ? toScheduleRule(changes.schedule) : current.schedule_rule;
        const narrowed = narrowsPermission(
          { validFrom: current.valid_from, validUntil: current.valid_until, scheduleRule: current.schedule_rule },
          { validFrom, validUntil, scheduleRule },
        );
        await client.query(
          `UPDATE access_grants SET valid_from = $2, valid_until = $3, schedule_rule = $4,
             restricted_at = CASE WHEN $5::boolean THEN now() ELSE restricted_at END
           WHERE grant_id = $1`,
          [id, validFrom, validUntil, JSON.stringify(scheduleRule), narrowed],
        );
        // Narrowed: credentials issued under the old rules are revoked here and, through a new revocation-list
        // version, at the door (the door lists the user until those credentials have expired; SW-T35).
        if (narrowed) await invalidateCredentials(client, current);
        await audit(client, actor, "permission.update", id, narrowed ? { ...changes, narrowed: true } : changes);
        return findPermission(client, id);
      });
      return { body: toApiPermission(row) };
    },

    // Soft delete: grant revoked, open credentials for that user + door revoked.
    async remove({ id, actor }) {
      await inTransaction(pool, async (client) => {
        const current = await findPermission(client, id, { lock: true });
        await client.query(
          "UPDATE access_grants SET grant_status = 'revoked', revoked_at = now() WHERE grant_id = $1",
          [id],
        );
        await invalidateCredentials(client, current);
        await audit(client, actor, "permission.revoke", id, {});
      });
      return { status: 204 };
    },
  };
}

export const isPermissionId = isUuid;
