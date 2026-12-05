// Access logs (SW-T4 /access-logs), read-only for now.
// Source table: access_events (door events uploaded by the device, SW-T3).
// Not stored yet, so not returned: issuance decisions (`dec-<n>`), review status and risk score.
// A door event's id is `evt-<access_events.event_id>`. event_id is CE's uuid5("<device_id>:<seq>"), unique even
// when a door's device is replaced and its sequence starts again (review of PR #36); the door's own seq stays in `seq`.
import { notFound } from "../auth/errors.js";
import { iso, params } from "../lib/db.js";
import { cursorTime, encodeCursor, isUuid, readQuery } from "../lib/query.js";

const LOG_ID = /^evt-([0-9a-f-]{36})$/;

const SELECT = `
  SELECT e.event_id, e.door_id, e.device_sequence, e.user_id, e.credential_ref, e.decision, e.reason_code,
         e.occurred_at_device, e.received_at_server, ${cursorTime("e.occurred_at_device")} AS cursor_time,
         (to_jsonb(d) -> 'ble_id')::bigint AS door_ble_id, d.display_name AS door_name, u.display_name AS user_name
  FROM access_events e
  JOIN doors d ON d.door_id = e.door_id
  LEFT JOIN users u ON u.user_id = e.user_id`;

export function toApiLog(row) {
  return {
    id: `evt-${row.event_id}`,
    occurredAt: iso(row.occurred_at_device),
    receivedAt: iso(row.received_at_server),
    userId: row.user_id,
    userName: row.user_name ?? null,
    doorId: row.door_id,
    doorName: row.door_name,
    credentialId: row.credential_ref ? row.credential_ref.replaceAll("-", "") : null,
    decision: row.decision.toUpperCase(),
    reasonCode: row.reason_code,
    source: "device",
    seq: Number(row.device_sequence),
    offlineGrant: false,
    reviewStatus: "not_required",
    reviewedBy: null,
    rssi: null,
    riskScore: null,
  };
}

const eventIdOf = (value) => {
  const match = LOG_ID.exec(value);
  return match && isUuid(match[1]) ? match[1] : null;
};

export const isLogId = (value) => eventIdOf(value) !== null || /^dec-[0-9]{1,19}$/.test(value);

export function createAccessLogHandlers({ pool }) {
  return {
    async list({ query }) {
      const q = readQuery(query, {
        from: "timestamp",
        to: "timestamp",
        userId: "uuid",
        doorId: "uuid",
        decision: ["GRANTED", "DENIED"],
        source: ["issuance", "device"],
        reviewStatus: ["not_required", "pending", "approved", "flagged"],
        minRiskScore: "number01",
      });
      const empty = { body: { data: [], page: { limit: q.limit, nextCursor: null } } };
      // Only device events with no review and no risk score exist so far.
      if (q.source === "issuance" || (q.reviewStatus && q.reviewStatus !== "not_required") || q.minRiskScore > 0) {
        return empty;
      }
      const p = params();
      const where = [];
      if (q.cursor) {
        where.push(`(e.occurred_at_device, e.event_id) < (${p.add(q.cursor.time)}::timestamptz, ${p.add(q.cursor.id)}::uuid)`);
      }
      if (q.from) where.push(`e.occurred_at_device >= ${p.add(q.from)}`);
      if (q.to) where.push(`e.occurred_at_device < ${p.add(q.to)}`);
      if (q.userId) where.push(`e.user_id = ${p.add(q.userId)}`);
      if (q.doorId) where.push(`e.door_id = ${p.add(q.doorId)}`);
      if (q.decision) where.push(`e.decision = ${p.add(q.decision.toLowerCase())}`);
      const { rows } = await pool.query(
        `${SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY e.occurred_at_device DESC, e.event_id DESC LIMIT ${p.add(q.limit + 1)}`,
        p.values,
      );
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      return {
        body: {
          data: page.map(toApiLog),
          page: {
            limit: q.limit,
            nextCursor: rows.length > q.limit ? encodeCursor(last.cursor_time, last.event_id) : null,
          },
        },
      };
    },

    async get({ id }) {
      const eventId = eventIdOf(id);
      if (!eventId) throw notFound("Log entry not found");
      const { rows } = await pool.query(`${SELECT} WHERE e.event_id = $1`, [eventId]);
      if (!rows[0]) throw notFound("Log entry not found");
      return { body: toApiLog(rows[0]) };
    },
  };
}
