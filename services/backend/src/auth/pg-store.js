// PostgreSQL auth store. `db` is anything with `query(text, params)` returning `{ rows, rowCount }`,
// for example a `pg` Pool. Tables: users (0001, 0003, 0004) and refresh_tokens (0004).
const USER_COLUMNS = `user_id, email, display_name, system_role, account_status, password_hash,
  token_version, last_login_at, created_at, updated_at, to_jsonb(users) -> 'ble_id' AS ble_id`;

const toUser = (row) =>
  row && {
    id: row.user_id,
    bleId: row.ble_id ?? null,
    email: row.email,
    displayName: row.display_name,
    role: row.system_role,
    status: row.account_status,
    passwordHash: row.password_hash,
    tokenVersion: row.token_version,
    lastLoginAt: row.last_login_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };

export const toUserRow = (row) => (row ? toUser(row) : null);

const toRefresh = (row) =>
  row && {
    sessionId: row.session_id,
    userId: row.user_id,
    client: row.client,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    revokedAt: row.revoked_at,
    sessionRevoked: row.session_revoked,
  };

export function createPgAuthStore(db) {
  return {
    async findUserByEmail(emailNormalized) {
      const { rows } = await db.query(`SELECT ${USER_COLUMNS} FROM users WHERE email_normalized = $1`, [
        emailNormalized,
      ]);
      return toUser(rows[0]) ?? null;
    },
    async findUserById(id) {
      const { rows } = await db.query(`SELECT ${USER_COLUMNS} FROM users WHERE user_id = $1`, [id]);
      return toUser(rows[0]) ?? null;
    },
    async recordLogin(userId, at) {
      await db.query("UPDATE users SET last_login_at = $2 WHERE user_id = $1", [userId, at]);
    },
    async insertRefreshToken({ tokenHash, sessionId, userId, client, issuedAt, expiresAt }) {
      await db.query(
        `INSERT INTO refresh_tokens (token_hash, session_id, user_id, client, issued_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [tokenHash, sessionId, userId, client, issuedAt, expiresAt],
      );
    },
    async findRefreshToken(tokenHash) {
      // session_revoked: once any token of the session was revoked, the whole session is dead,
      // including a token that a parallel refresh inserted after the revocation.
      const { rows } = await db.query(
        `SELECT r.*, EXISTS (SELECT 1 FROM refresh_tokens s WHERE s.session_id = r.session_id AND s.revoked_at IS NOT NULL)
           AS session_revoked
         FROM refresh_tokens r WHERE r.token_hash = $1`,
        [tokenHash],
      );
      return toRefresh(rows[0]) ?? null;
    },
    async markRefreshTokenUsed(tokenHash, at) {
      const { rowCount } = await db.query(
        `UPDATE refresh_tokens SET used_at = $2
         WHERE token_hash = $1 AND used_at IS NULL AND revoked_at IS NULL`,
        [tokenHash, at],
      );
      return rowCount === 1;
    },
    async revokeSession(sessionId, at) {
      await db.query("UPDATE refresh_tokens SET revoked_at = $2 WHERE session_id = $1 AND revoked_at IS NULL", [
        sessionId,
        at,
      ]);
    },
  };
}
