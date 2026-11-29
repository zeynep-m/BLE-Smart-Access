// User management for admins (SW-T10, SW-T4 /users). Uses the same user rows as login.
import { randomUUID } from "node:crypto";
import { conflict, notFound } from "../auth/errors.js";
import { hashPassword } from "../auth/passwords.js";
import { normalizeEmail, toApiUser } from "../auth/service.js";
import { encodeCursor, validateUserCreate, validateUserQuery, validateUserUpdate } from "./validate.js";

// API `user` = DB `member` (SW-T4 Role schema).
const dbRole = (apiRole) => (apiRole === "admin" ? "admin" : "member");

export function createUserService({ store, now = () => new Date() }) {
  async function mustFind(id) {
    const user = await store.findUserById(id);
    if (!user) throw notFound("User not found");
    return user;
  }

  return {
    async list(searchParams) {
      const query = validateUserQuery(searchParams);
      const rows = await store.listUsers({ ...query, role: query.role && dbRole(query.role), limit: query.limit + 1 });
      const hasMore = rows.length > query.limit;
      const page = rows.slice(0, query.limit);
      return {
        data: page.map(toApiUser),
        page: { limit: query.limit, nextCursor: hasMore ? encodeCursor(page.at(-1)) : null },
      };
    },

    async get(id) {
      return toApiUser(await mustFind(id));
    },

    async create(body, actor) {
      const input = validateUserCreate(body);
      const at = now();
      const user = {
        id: randomUUID(),
        email: input.email,
        emailNormalized: normalizeEmail(input.email),
        displayName: input.fullName,
        role: dbRole(input.role),
        status: "active",
        passwordHash: await hashPassword(input.initialPassword),
        createdAt: at,
        updatedAt: at,
      };
      const created = await store.createUser(user, {
        actorUserId: actor.id,
        action: "user.create",
        details: { email: input.email, role: input.role },
      });
      if (!created) throw conflict("A user with this email already exists");
      return toApiUser(created);
    },

    async update(id, body, actor) {
      const changes = validateUserUpdate(body);
      const current = await mustFind(id);
      const next = {
        displayName: changes.fullName ?? current.displayName,
        role: changes.role ? dbRole(changes.role) : current.role,
        status: changes.status ?? current.status,
      };
      if (id === actor.id && (next.role !== "admin" || next.status !== "active")) {
        throw conflict("You cannot remove your own admin access");
      }
      // Role or status changes end the user's sessions and old tokens (SW-T6 `ver` claim).
      const revokeAccess = next.role !== current.role || next.status !== current.status;
      const updated = await store.updateUser(id, next, {
        at: now(),
        revokeAccess,
        actorUserId: actor.id,
        action: "user.update",
        details: changes,
      });
      return toApiUser(updated);
    },

    // DELETE /users/{id}: soft delete = disabled.
    async deactivate(id, actor) {
      const current = await mustFind(id);
      if (id === actor.id) throw conflict("You cannot deactivate yourself");
      if (current.status === "disabled") return;
      await store.updateUser(id, { displayName: current.displayName, role: current.role, status: "disabled" }, {
        at: now(),
        revokeAccess: true,
        actorUserId: actor.id,
        action: "user.deactivate",
        details: {},
      });
    },
  };
}
