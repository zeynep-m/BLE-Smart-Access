// In-memory auth store for tests and local runs without PostgreSQL.
// Same methods as pg-store.js.
export function createMemoryAuthStore() {
  const users = new Map();
  const refreshTokens = new Map();
  const key = (hash) => Buffer.from(hash).toString("hex");

  return {
    users,
    refreshTokens,

    addUser(user) {
      const now = new Date();
      const row = {
        role: "member",
        status: "active",
        tokenVersion: 1,
        lastLoginAt: null,
        createdAt: now,
        updatedAt: now,
        ...user,
      };
      users.set(row.id, row);
      return row;
    },
    async findUserByEmail(emailNormalized) {
      return [...users.values()].find((user) => user.email.trim().toLowerCase() === emailNormalized) ?? null;
    },
    async findUserById(id) {
      return users.get(id) ?? null;
    },
    async recordLogin(userId, at) {
      const user = users.get(userId);
      if (user) user.lastLoginAt = at;
    },
    async insertRefreshToken(row) {
      refreshTokens.set(key(row.tokenHash), { ...row, usedAt: null, revokedAt: null });
    },
    async findRefreshToken(tokenHash) {
      const row = refreshTokens.get(key(tokenHash));
      if (!row) return null;
      const sessionRevoked = [...refreshTokens.values()].some((r) => r.sessionId === row.sessionId && r.revokedAt);
      return { ...row, sessionRevoked };
    },
    async markRefreshTokenUsed(tokenHash, at) {
      const row = refreshTokens.get(key(tokenHash));
      if (!row || row.usedAt || row.revokedAt) return false;
      row.usedAt = at;
      return true;
    },
    async revokeSession(sessionId, at) {
      for (const row of refreshTokens.values()) {
        if (row.sessionId === sessionId && !row.revokedAt) row.revokedAt = at;
      }
    },
  };
}
