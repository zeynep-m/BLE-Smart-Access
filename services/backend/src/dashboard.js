import { validationFailed } from "./auth/errors.js";
import { isTimestamp } from "./lib/query.js";

export function createDashboardHandlers({ pool }) {
  return {
    async list({ query }) {
      const from = query.get("from");
      const to = query.get("to");
      if (!isTimestamp(from) || !isTimestamp(to) || Date.parse(to) <= Date.parse(from) ||
          Date.parse(to) - Date.parse(from) > 48 * 60 * 60 * 1000) {
        throw validationFailed([{ field: "from/to", issue: "must be a valid time range of at most 48 hours" }]);
      }

      const { rows } = await pool.query(`
        SELECT
          (SELECT count(*) FROM users WHERE account_status = 'active') AS active_users,
          (SELECT count(*) FROM doors WHERE door_status = 'active') AS active_doors,
          (SELECT count(*) FROM access_grants
           WHERE grant_status = 'active' AND valid_from <= now()
             AND (valid_until IS NULL OR valid_until > now())) AS active_permissions,
          count(*) AS records,
          count(*) FILTER (WHERE decision = 'granted') AS granted,
          count(*) FILTER (WHERE decision = 'denied') AS denied
        FROM (
          SELECT decision FROM access_events WHERE occurred_at_device >= $1::timestamptz AND occurred_at_device < $2::timestamptz
          UNION ALL
          SELECT decision FROM access_decisions WHERE evaluated_at >= $1::timestamptz AND evaluated_at < $2::timestamptz
        ) records`, [from, to]);
      const row = rows[0];
      const counts = [row.active_users, row.active_doors, row.active_permissions, row.records, row.granted, row.denied].map(Number);
      if (!counts.every((count) => Number.isSafeInteger(count) && count >= 0)) {
        throw new Error("Dashboard count exceeds the supported range");
      }
      const [activeUsers, activeDoors, activePermissions, records, granted, denied] = counts;
      return { body: { activeUsers, activeDoors, activePermissions, records, granted, denied } };
    },
  };
}
