import { randomUUID } from "node:crypto";

export const notificationTypes = new Set([
  "access_granted",
  "access_denied",
  "device_warning",
  "permission_changed",
  "system",
]);

export function encodeCursor(createdAt, id) {
  return Buffer.from(`${createdAt.toISOString()}:${id}`).toString("base64url");
}

export function decodeCursor(value) {
  if (!value) return null;
  let decoded;
  try {
    decoded = Buffer.from(value, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const separator = decoded.lastIndexOf(":");
  if (separator < 0) return null;
  const createdAt = decoded.slice(0, separator);
  const id = decoded.slice(separator + 1);
  if (!/^[0-9a-f-]{36}$/i.test(id) || Number.isNaN(Date.parse(createdAt))) return null;
  return { createdAt: new Date(createdAt), id };
}

export function toNotification(row) {
  return {
    id: row.notification_id,
    userId: row.user_id,
    type: row.notification_type,
    title: row.title,
    message: row.message,
    doorId: row.door_id,
    accessLogId: row.access_event_id,
    read: row.read_at !== null,
    createdAt: new Date(row.created_at).toISOString(),
    readAt: row.read_at === null ? null : new Date(row.read_at).toISOString(),
  };
}

export async function createNotification(pool, input) {
  if (!notificationTypes.has(input.type)) {
    throw new Error("invalid notification type");
  }
  const result = await pool.query(
    `INSERT INTO notifications
      (notification_id, user_id, notification_type, title, message, door_id, access_event_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING notification_id, user_id, notification_type, title, message,
       door_id, access_event_id, read_at, created_at`,
    [
      input.id ?? randomUUID(),
      input.userId,
      input.type,
      input.title,
      input.message,
      input.doorId ?? null,
      input.accessLogId ?? null,
    ],
  );
  return toNotification(result.rows[0]);
}

export async function listNotifications(pool, userId, { limit, cursor, unread }) {
  const values = [userId];
  const conditions = ["user_id = $1"];
  if (unread) conditions.push("read_at IS NULL");
  if (cursor) {
    values.push(cursor.createdAt, cursor.id);
    conditions.push(`(created_at, notification_id) < ($${values.length - 1}, $${values.length})`);
  }
  values.push(limit + 1);
  const result = await pool.query(
    `SELECT notification_id, user_id, notification_type, title, message,
        door_id, access_event_id, read_at, created_at
     FROM notifications
     WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC, notification_id DESC
     LIMIT $${values.length}`,
    values,
  );
  const rows = result.rows.slice(0, limit);
  const nextCursor =
    result.rows.length > limit
      ? encodeCursor(new Date(rows.at(-1).created_at), rows.at(-1).notification_id)
      : null;
  const unreadResult = await pool.query(
    "SELECT count(*)::int AS count FROM notifications WHERE user_id = $1 AND read_at IS NULL",
    [userId],
  );
  return {
    data: rows.map(toNotification),
    page: { limit, nextCursor },
    unreadCount: unreadResult.rows[0].count,
  };
}

export async function markNotificationRead(pool, userId, notificationId) {
  const result = await pool.query(
    `UPDATE notifications
     SET read_at = COALESCE(read_at, now())
     WHERE notification_id = $1 AND user_id = $2
     RETURNING notification_id, user_id, notification_type, title, message,
       door_id, access_event_id, read_at, created_at`,
    [notificationId, userId],
  );
  return result.rows[0] ? toNotification(result.rows[0]) : null;
}

export async function markNotificationsRead(pool, userId, notificationIds) {
  const result = await pool.query(
    `UPDATE notifications
     SET read_at = COALESCE(read_at, now())
     WHERE user_id = $1 AND notification_id = ANY($2::uuid[]) AND read_at IS NULL`,
    [userId, notificationIds],
  );
  return {
    updated: result.rowCount,
    ignored: notificationIds.length - result.rowCount,
  };
}
