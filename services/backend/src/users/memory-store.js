// In-memory user store for tests. Shares users and refresh tokens with the auth memory store.
export function createMemoryUserStore(authStore) {
  const { users, refreshTokens } = authStore;
  const audit = [];

  const time = (value) => new Date(value).getTime();
  const sorted = () =>
    [...users.values()].sort((a, b) => time(b.createdAt) - time(a.createdAt) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));

  return {
    audit,
    findUserById: (id) => authStore.findUserById(id),

    async listUsers({ limit, cursor, q, role, status }) {
      return sorted()
        .filter(
          (user) =>
            !cursor ||
            time(user.createdAt) < time(cursor.createdAt) ||
            (time(user.createdAt) === time(cursor.createdAt) && user.id < cursor.id),
        )
        .filter((user) => !q || `${user.displayName ?? ""} ${user.email}`.toLowerCase().includes(q.toLowerCase()))
        .filter((user) => !role || user.role === role)
        .filter((user) => !status || user.status === status)
        .slice(0, limit);
    },

    async createUser(user, { actorUserId, action, details }) {
      if ([...users.values()].some((row) => row.email.trim().toLowerCase() === user.emailNormalized)) return null;
      const row = authStore.addUser({ ...user, bleId: users.size + 1 });
      audit.push({ actorUserId, action, entityId: row.id, details });
      return row;
    },

    async updateUser(id, changes, { at, skipIfUnchanged = false, actorUserId, action, details }) {
      const user = users.get(id);
      if (!user) return null;
      const next = {
        displayName: changes.displayName ?? user.displayName,
        role: changes.role ?? user.role,
        status: changes.status ?? user.status,
      };
      if (skipIfUnchanged && next.displayName === user.displayName &&
          next.role === user.role && next.status === user.status) return user;
      const revokeAccess = next.role !== user.role || next.status !== user.status;
      Object.assign(user, next, { updatedAt: at });
      if (revokeAccess) {
        user.tokenVersion += 1;
        for (const token of refreshTokens.values()) {
          if (token.userId === id && !token.revokedAt) token.revokedAt = at;
        }
      }
      audit.push({ actorUserId, action, entityId: id, details });
      return user;
    },
  };
}
