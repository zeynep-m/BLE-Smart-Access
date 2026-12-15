// Doors (SW-T10, SW-T4 /doors). A door has at most one active device (door_devices, migration 0003).
import { randomUUID } from "node:crypto";
import { conflict, notFound, validationFailed } from "../auth/errors.js";
import { ceUnavailable, createCeClient } from "../ce/client.js";
import { inTransaction, iso, params, writeAudit } from "../lib/db.js";
import { cursorTime, encodeCursor, isUuid, readQuery, rejectUnknown } from "../lib/query.js";

export const ONLINE_WINDOW_SECONDS = 5 * 60;
const OFFLINE_MODES = ["enabled", "disabled"];
const FAIL_MODES = ["fail_secure", "fail_safe"];
const STATUSES = ["active", "disabled", "maintenance"];
const DEVICE_ID = /^ACD-[0-9]{4}$/;

// ---------- validation ----------

function checkFields(body, details, { create }) {
  const text = (field, max) => {
    if (!(field in body)) return;
    const value = body[field];
    const min = field === "name" ? 1 : 0;
    if (typeof value !== "string" || value.trim().length < min || value.trim().length > max) {
      details.push({ field, issue: `must be ${min} to ${max} characters` });
    }
  };
  text("name", 80);
  text("location", 160);
  if ("deviceId" in body && (typeof body.deviceId !== "string" || !DEVICE_ID.test(body.deviceId))) {
    details.push({ field: "deviceId", issue: "must look like ACD-0001" });
  }
  if ("offlineMode" in body && !OFFLINE_MODES.includes(body.offlineMode)) {
    details.push({ field: "offlineMode", issue: "must be enabled or disabled" });
  }
  if ("rssiThreshold" in body && !(Number.isInteger(body.rssiThreshold) && body.rssiThreshold >= -100 && body.rssiThreshold <= 0)) {
    details.push({ field: "rssiThreshold", issue: "must be an integer from -100 to 0" });
  }
  if ("failMode" in body && !FAIL_MODES.includes(body.failMode)) {
    details.push({ field: "failMode", issue: "must be fail_secure or fail_safe" });
  }
  if (!create && "status" in body && !STATUSES.includes(body.status)) {
    details.push({ field: "status", issue: "must be active, disabled or maintenance" });
  }
}

export function validateDoorCreate(body) {
  const details = [];
  rejectUnknown(body, ["name", "location", "deviceId", "offlineMode", "rssiThreshold", "failMode"], details);
  if (!("name" in body)) details.push({ field: "name", issue: "is required" });
  if (!("deviceId" in body)) details.push({ field: "deviceId", issue: "is required" });
  checkFields(body, details, { create: true });
  if (details.length) throw validationFailed(details);
  return {
    name: body.name.trim(),
    location: body.location?.trim() || null,
    deviceId: body.deviceId,
    offlineMode: body.offlineMode ?? "enabled",
    rssiThreshold: body.rssiThreshold ?? -70,
    failMode: body.failMode ?? "fail_secure",
  };
}

export function validateDoorUpdate(body) {
  const details = [];
  const allowed = ["name", "location", "deviceId", "offlineMode", "rssiThreshold", "failMode", "status"];
  rejectUnknown(body, allowed, details);
  if (Object.keys(body).length === 0) details.push({ field: "body", issue: "must contain at least one field" });
  checkFields(body, details, { create: false });
  if (details.length) throw validationFailed(details);
  const changes = { ...body };
  if (typeof changes.name === "string") changes.name = changes.name.trim();
  if (typeof changes.location === "string") changes.location = changes.location.trim() || null;
  return changes;
}

// ---------- database ----------

const DOOR_SELECT = `
  SELECT d.door_id, (to_jsonb(d) -> 'ble_id')::bigint AS ble_id, d.display_name, d.location_label, d.door_status,
         d.offline_mode, d.rssi_threshold, d.fail_mode, d.created_at, d.updated_at,
         dev.device_ref, dev.device_status, dev.last_sync_at, dev.firmware_version,
         (dev.device_status = 'active' AND dev.last_sync_at > now() - make_interval(secs => ${ONLINE_WINDOW_SECONDS}))
           IS TRUE AS online
  FROM doors d
  LEFT JOIN LATERAL (
    SELECT device_ref, device_status, last_sync_at, firmware_version
    FROM door_devices WHERE door_id = d.door_id
    ORDER BY (device_status = 'active') DESC, created_at DESC LIMIT 1
  ) dev ON true`;

export function toApiDoor(row) {
  const door = {
    id: row.door_id,
    name: row.display_name,
    location: row.location_label,
    deviceId: row.device_ref,
    // False when the door has no active device and deviceId names the last revoked one (or none).
    deviceActive: row.device_status === "active",
    bleLocalName: row.device_ref,
    offlineMode: row.offline_mode,
    rssiThreshold: row.rssi_threshold,
    failMode: row.fail_mode,
    status: row.door_status,
    connectivity: {
      online: row.online,
      lastSyncAt: iso(row.last_sync_at),
      firmwareVersion: row.firmware_version ?? null,
    },
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
  if (row.ble_id != null) door.bleId = Number(row.ble_id);
  return door;
}

const audit = (client, actor, action, doorId, details) =>
  writeAudit(client, { actorUserId: actor.id, action, entityType: "door", entityId: doorId, details });

async function findDoor(db, id) {
  const { rows } = await db.query(`${DOOR_SELECT} WHERE d.door_id = $1`, [id]);
  if (!rows[0]) throw notFound("Door not found");
  return rows[0];
}

async function lockDoor(client, id) {
  const { rowCount } = await client.query("SELECT 1 FROM doors WHERE door_id = $1 FOR UPDATE", [id]);
  if (rowCount === 0) throw notFound("Door not found");
}

// Revokes BLE credentials that were issued for a door and not used yet.
const revokeDoorCredentials = (client, doorId) =>
  client.query(
    "UPDATE credential_issuances SET credential_status = 'revoked' WHERE door_id = $1 AND credential_status = 'issued'",
    [doorId],
  );

const DOOR_KEY = /^[0-9a-f]{64}$/;

// ce defaults to the real CE security service (CE_SECURITY_URL, CE_INTERNAL_TOKEN); tests pass a stand-in.
export function createDoorHandlers({ pool, ce = createCeClient() }) {
  return {
    async list({ query }) {
      const q = readQuery(query, { online: "boolean", status: STATUSES });
      const search = query.get("q")?.trim() || null;
      if (search && search.length > 160) throw validationFailed([{ field: "q", issue: "must be at most 160 characters" }]);
      const p = params();
      const where = [];
      if (q.cursor) where.push(`(d.created_at, d.door_id) < (${p.add(q.cursor.time)}::timestamptz, ${p.add(q.cursor.id)}::uuid)`);
      if (q.online !== null) where.push(`online = ${p.add(q.online)}`);
      if (q.status !== null) where.push(`d.door_status = ${p.add(q.status)}`);
      if (search) {
        const term = p.add(search);
        where.push(`(strpos(lower(d.door_id::text), lower(${term})) > 0 OR
          strpos(lower(d.display_name), lower(${term})) > 0 OR
          strpos(lower(coalesce(d.location_label, '')), lower(${term})) > 0 OR
          strpos(lower(coalesce(d.device_ref, '')), lower(${term})) > 0)`);
      }
      const { rows } = await pool.query(
        `SELECT d.*, ${cursorTime("d.created_at")} AS cursor_time FROM (${DOOR_SELECT}) AS d ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY d.created_at DESC, d.door_id DESC LIMIT ${p.add(q.limit + 1)}`,
        p.values,
      );
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      return {
        body: {
          data: page.map(toApiDoor),
          page: { limit: q.limit, nextCursor: rows.length > q.limit ? encodeCursor(last.cursor_time, last.door_id) : null },
        },
      };
    },

    async get({ id }) {
      return { body: toApiDoor(await findDoor(pool, id)) };
    },

    async create({ body, actor }) {
      const input = validateDoorCreate(body);
      const doorId = randomUUID();
      const deviceId = randomUUID();
      let doorKey;
      try {
        const row = await inTransaction(pool, async (client) => {
          await client.query(
            `INSERT INTO doors (door_id, display_name, location_label, offline_mode, rssi_threshold, fail_mode)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [doorId, input.name, input.location, input.offlineMode, input.rssiThreshold, input.failMode],
          );
          await client.query(
            `INSERT INTO door_devices (device_id, door_id, device_ref, registered_by_user_id, device_status)
             VALUES ($1, $2, $3, $4, 'active')`,
            [deviceId, doorId, input.deviceId, actor.id],
          );
          await audit(client, actor, "door.create", doorId, { name: input.name, deviceId: input.deviceId });
          const created = await findDoor(client, doorId);
          // The door key comes from the CE security service (HMAC of its master key and the door's bleId,
          // CE-T7 credential v1). It is returned once to the installer and never stored; if CE cannot give it,
          // the door is not created, so a door never exists without a key.
          const key = await ce.doorKey({ doorBleId: Number(created.ble_id) }).catch(() => null);
          if (typeof key?.door_key !== "string" || !DOOR_KEY.test(key.door_key)) throw ceUnavailable();
          await client.query("UPDATE door_devices SET key_id = $2 WHERE device_id = $1", [deviceId, key.key_id ?? null]);
          doorKey = key.door_key;
          return created;
        });
        return {
          status: 201,
          body: { ...toApiDoor(row), doorKey },
          headers: { location: `/api/v1/doors/${doorId}` },
        };
      } catch (error) {
        if (error.code === "23505") throw conflict("This device is already registered");
        throw error;
      }
    },

    async update({ id, body, actor }) {
      const changes = validateDoorUpdate(body);
      try {
        const row = await inTransaction(pool, async (client) => {
          // Lock the door row so two admins cannot replace its device at the same time.
          await lockDoor(client, id);
          const current = await findDoor(client, id);
          const replacingDevice = Boolean(changes.deviceId && changes.deviceId !== current.device_ref);
          const hasActiveDevice = current.device_status === "active" || replacingDevice;
          if ((changes.status ?? current.door_status) === "active" && !hasActiveDevice) {
            throw conflict("This door has no active device; send deviceId to activate it");
          }
          const p = params();
          const sets = [];
          const column = { name: "display_name", location: "location_label", offlineMode: "offline_mode",
            rssiThreshold: "rssi_threshold", failMode: "fail_mode", status: "door_status" };
          for (const [field, name] of Object.entries(column)) {
            if (field in changes) sets.push(`${name} = ${p.add(changes[field])}`);
          }
          if (sets.length) {
            await client.query(`UPDATE doors SET ${sets.join(", ")}, updated_at = now() WHERE door_id = ${p.add(id)}`, p.values);
          }
          if (replacingDevice) {
            // Replace the device: old active row becomes history, new row becomes active.
            await client.query(
              "UPDATE door_devices SET device_status = 'revoked' WHERE door_id = $1 AND device_status = 'active'",
              [id],
            );
            await client.query(
              `INSERT INTO door_devices (device_id, door_id, device_ref, registered_by_user_id, device_status)
               VALUES ($1, $2, $3, $4, 'active')`,
              [randomUUID(), id, changes.deviceId, actor.id],
            );
            await client.query("UPDATE doors SET updated_at = now() WHERE door_id = $1", [id]);
          }
          if (changes.status && changes.status !== "active" && current.door_status === "active") {
            await revokeDoorCredentials(client, id);
          }
          await audit(client, actor, "door.update", id, changes);
          return findDoor(client, id);
        });
        return { body: toApiDoor(row) };
      } catch (error) {
        if (error.code === "23505") throw conflict("This device is already registered");
        throw error;
      }
    },

    // Soft delete: door disabled, active device revoked, open credentials revoked.
    async remove({ id, actor }) {
      await inTransaction(pool, async (client) => {
        await lockDoor(client, id);
        const current = await findDoor(client, id);
        if (current.door_status === "disabled" && current.device_status !== "active") return;
        await client.query("UPDATE doors SET door_status = 'disabled', updated_at = now() WHERE door_id = $1", [id]);
        await client.query(
          "UPDATE door_devices SET device_status = 'revoked' WHERE door_id = $1 AND device_status = 'active'",
          [id],
        );
        await revokeDoorCredentials(client, id);
        await audit(client, actor, "door.disable", id);
      });
      return { status: 204 };
    },
  };
}

export const isDoorId = isUuid;
