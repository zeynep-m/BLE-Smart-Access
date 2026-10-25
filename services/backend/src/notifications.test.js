import test from "node:test";
import assert from "node:assert/strict";
import {
  createNotification,
  decodeCursor,
  encodeCursor,
  listNotifications,
  markNotificationRead,
  markNotificationsRead,
  toNotification,
} from "./notifications.js";

test("notification cursors round-trip", () => {
  const createdAt = new Date("2026-10-25T10:00:00.000Z");
  const id = "00000000-0000-4000-8000-000000000001";
  const cursor = encodeCursor(createdAt, id);

  assert.deepEqual(decodeCursor(cursor), { createdAt, id });
});

test("invalid notification cursors are rejected", () => {
  assert.equal(decodeCursor("not-a-cursor"), null);
  assert.equal(decodeCursor("!!!"), null);
});

test("notification rows map to the API shape", () => {
  assert.deepEqual(
    toNotification({
      notification_id: "00000000-0000-4000-8000-000000000001",
      user_id: "00000000-0000-4000-8000-000000000002",
      notification_type: "system",
      title: "System notice",
      message: "Test message",
      door_id: null,
      access_event_id: null,
      read_at: null,
      created_at: "2026-10-25T10:00:00.000Z",
    }),
    {
      id: "00000000-0000-4000-8000-000000000001",
      userId: "00000000-0000-4000-8000-000000000002",
      type: "system",
      title: "System notice",
      message: "Test message",
      doorId: null,
      accessLogId: null,
      read: false,
      createdAt: "2026-10-25T10:00:00.000Z",
      readAt: null,
    },
  );
});

test("notification creation uses the allowlisted type and maps the returned row", async () => {
  const pool = {
    query: async (sql, values) => {
      assert.match(sql, /INSERT INTO notifications/);
      assert.equal(values[2], "system");
      return {
        rows: [{
          notification_id: values[0],
          user_id: values[1],
          notification_type: values[2],
          title: values[3],
          message: values[4],
          door_id: null,
          access_event_id: null,
          read_at: null,
          created_at: "2026-10-25T10:00:00.000Z",
        }],
      };
    },
  };
  const notification = await createNotification(pool, {
    id: "00000000-0000-4000-8000-000000000003",
    userId: "00000000-0000-4000-8000-000000000002",
    type: "system",
    title: "System notice",
    message: "Test message",
  });
  assert.equal(notification.type, "system");
  await assert.rejects(
    createNotification(pool, { ...notification, type: "secret" }),
    /invalid notification type/,
  );
});

test("list and read operations enforce the recipient and idempotent updates", async () => {
  const row = {
    notification_id: "00000000-0000-4000-8000-000000000004",
    user_id: "00000000-0000-4000-8000-000000000002",
    notification_type: "system",
    title: "System notice",
    message: "Test message",
    door_id: null,
    access_event_id: null,
    read_at: null,
    created_at: "2026-10-25T10:00:00.000Z",
  };
  const pool = {
    query: async (sql, values) => {
      if (sql.includes("FROM notifications") && sql.includes("ORDER BY")) {
        assert.equal(values[0], row.user_id);
        return { rows: [row] };
      }
      if (sql.includes("count(*)")) return { rows: [{ count: 1 }] };
      if (sql.includes("SET read_at")) {
        if (sql.includes("ANY")) {
          assert.equal(values[0], row.user_id);
          return { rowCount: 1, rows: [] };
        }
        assert.equal(values[1], row.user_id);
        return { rowCount: 1, rows: [{ ...row, read_at: "2026-10-25T10:01:00.000Z" }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const page = await listNotifications(pool, row.user_id, {
    limit: 10,
    cursor: null,
    unread: true,
  });
  assert.equal(page.data[0].userId, row.user_id);
  const read = await markNotificationRead(pool, row.user_id, row.notification_id);
  assert.equal(read.read, true);
  const bulk = await markNotificationsRead(pool, row.user_id, [row.notification_id]);
  assert.deepEqual(bulk, { updated: 1, ignored: 0 });
});
