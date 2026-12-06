// PostgreSQL user store. `pool` is a `pg` Pool (needs `query` and `connect` for transactions).
import { toUserRow } from "../auth/pg-store.js";

const COLUMNS = `user_id, email, display_name, system_role, account_status, password_hash,
  token_version, last_login_at, created_at, updated_at, to_jsonb(users) -> 'ble_id' AS ble_id`;

async function inTransaction(pool, work) {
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

const writeAudit = (client, { actorUserId, action, entityId, details }) =>
  client.query(
    `INSERT INTO admin_audit_events (audit_event_id, actor_user_id, action_code, entity_type, entity_id, change_details)
     VALUES (gen_random_uuid(), $1, $2, 'user', $3, $4)`,
    [actorUserId, action, entityId, JSON.stringify(details)],
  );

// Escapes LIKE wildcards so a search for "a_b" matches the text literally.
const likePattern = (text) => `%${text.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;

export function createPgUserStore(pool) {
  return {
    async findUserById(id) {
      const { rows } = await pool.query(`SELECT ${COLUMNS} FROM users WHERE user_id = $1`, [id]);
      return toUserRow(rows[0]);
    },

    async listUsers({ limit, cursor, q, role, status }) {
      const where = [];
      const params = [];
      const next = (value) => {
        params.push(value);
        return `$${params.length}`;
      };
      if (cursor) {
        where.push(`(created_at, user_id) < (${next(cursor.createdAt)}::timestamptz, ${next(cursor.id)}::uuid)`);
      }
      if (q) {
        const pattern = next(likePattern(q));
        where.push(`(display_name ILIKE ${pattern} OR email_normalized ILIKE ${pattern})`);
      }
      if (role) where.push(`system_role = ${next(role)}`);
      if (status) where.push(`account_status = ${next(status)}`);
      const { rows } = await pool.query(
        `SELECT ${COLUMNS},
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
         FROM users ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY created_at DESC, user_id DESC LIMIT ${next(limit)}`,
        params,
      );
      return rows.map((row) => ({ ...toUserRow(row), cursorCreatedAt: row.cursor_created_at }));
    },

    // Returns null when the email is already taken.
    async createUser(user, auditInfo) {
      try {
        return await inTransaction(pool, async (client) => {
          const { rows } = await client.query(
            `INSERT INTO users (user_id, email, email_normalized, display_name, system_role, account_status,
               password_hash, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
             RETURNING ${COLUMNS}`,
            [user.id, user.email, user.emailNormalized, user.displayName, user.role, user.status,
              user.passwordHash, user.createdAt],
          );
          await writeAudit(client, { ...auditInfo, entityId: user.id });
          return toUserRow(rows[0]);
        });
      } catch (error) {
        if (error.code === "23505") return null;
        throw error;
      }
    },

    async updateUser(id, changes, { at, skipIfUnchanged = false, ...auditInfo }) {
      return inTransaction(pool, async (client) => {
        const locked = await client.query(`SELECT ${COLUMNS} FROM users WHERE user_id = $1 FOR UPDATE`, [id]);
        const current = toUserRow(locked.rows[0]);
        if (!current) return null;
        const next = {
          displayName: changes.displayName ?? current.displayName,
          role: changes.role ?? current.role,
          status: changes.status ?? current.status,
        };
        if (skipIfUnchanged && next.displayName === current.displayName &&
            next.role === current.role && next.status === current.status) return current;
        const revokeAccess = next.role !== current.role || next.status !== current.status;
        const { rows } = await client.query(
          `UPDATE users SET display_name = $2, system_role = $3, account_status = $4, updated_at = $5,
             token_version = token_version + CASE WHEN $6::boolean THEN 1 ELSE 0 END
           WHERE user_id = $1 RETURNING ${COLUMNS}`,
          [id, next.displayName, next.role, next.status, at, revokeAccess],
        );
        if (revokeAccess) {
          await client.query("UPDATE refresh_tokens SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL", [
            id,
            at,
          ]);
          await client.query(
            "UPDATE credential_issuances SET credential_status = 'revoked' WHERE user_id = $1 AND credential_status = 'issued'",
            [id],
          );
          // Doors where this user has a grant get a new revocation-list version (contracts/credentials).
          await client.query(
            `UPDATE door_devices SET policy_version = policy_version + 1
             WHERE device_status = 'active' AND door_id IN (SELECT door_id FROM access_grants WHERE user_id = $1)`,
            [id],
          );
        }
        await writeAudit(client, { ...auditInfo, entityId: id });
        return toUserRow(rows[0]);
      });
    },
  };
}
