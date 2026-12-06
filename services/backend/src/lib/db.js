// Small PostgreSQL helpers shared by the admin modules.

export async function inTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// One row in admin_audit_events per admin change (SW-T3 table).
export const writeAudit = (client, { actorUserId, action, entityType, entityId, details = {} }) =>
  client.query(
    `INSERT INTO admin_audit_events (audit_event_id, actor_user_id, action_code, entity_type, entity_id, change_details)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)`,
    [actorUserId, action, entityType, entityId, JSON.stringify(details)],
  );

// Builds "$1, $2, ..." placeholders while collecting the values.
export function params() {
  const values = [];
  return {
    values,
    add(value) {
      values.push(value);
      return `$${values.length}`;
    },
  };
}

export const iso = (value) => (value == null ? null : new Date(value).toISOString());
