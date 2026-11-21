// Access logs (SW-T4 /access-logs), read-only for now.
// Source table: access_events (door events uploaded by the device, SW-T3).
// Not stored yet, so not returned: issuance decisions (`dec-<n>`), review status and risk score.
import { notFound } from "../auth/errors.js";
import { iso, params } from "../lib/db.js";
import { encodeCursor, readQuery } from "../lib/query.js";

const LOG_ID = /^door-([0-9]{1,10})-([0-9]{1,19})$/;

const SELECT = `
  SELECT e.event_id, e.door_id, e.device_sequence, e.user_id, e.credential_ref, e.decision, e.reason_code,
         e.occurred_at_device, e.received_at_server,
         (to_jsonb(d) -> 'ble_id')::bigint AS door_ble_id, d.display_name AS door_name, u.display_name AS user_name
  FROM access_events e
  JOIN doors d ON d.door_id = e.door_id
  LEFT JOIN users u ON u.user_id = e.user_id`;

export function toApiLog(row) {
  return {
    id: `door-${row.door_ble_id}-${row.device_sequence}`,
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

export const isLogId = (value) => LOG_ID.test(value) || /^dec-[0-9]{1,19}$/.test(value);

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
            nextCursor: rows.length > q.limit ? encodeCursor(last.occurred_at_device, last.event_id) : null,
          },
        },
      };
    },

    async get({ id }) {
      const match = LOG_ID.exec(id);
      if (!match) throw notFound("Log entry not found");
      const { rows } = await pool.query(
        `${SELECT} WHERE (to_jsonb(d) -> 'ble_id')::bigint = $1 AND e.device_sequence = $2
         ORDER BY e.received_at_server DESC LIMIT 1`,
        [match[1], match[2]],
      );
      if (!rows[0]) throw notFound("Log entry not found");
      return { body: toApiLog(rows[0]) };
    },
  };
}
