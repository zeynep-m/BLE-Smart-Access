// HTTP routes for /api/v1/users (admin dashboard only).
import { readJson, sendError, sendJson } from "../auth/http.js";
import { requireAuth, requireDashboardAdmin } from "../auth/middleware.js";
import { notFound } from "../auth/errors.js";
import { isUuid } from "./validate.js";

const BASE = "/api/v1/users";

export function createUserRoutes({ authService, userService }) {
  return async function handleUserRoute(request, response) {
    const url = new URL(request.url, "http://localhost");
    const path = url.pathname.replace(/\/$/, "");
    if (path !== BASE && !path.startsWith(`${BASE}/`)) return false;

    const idPart = path === BASE ? null : path.slice(BASE.length + 1);
    if (idPart !== null && idPart.includes("/")) return false;

    try {
      const auth = await requireAuth(request, authService);
      requireDashboardAdmin(auth);
      const actor = auth.user;

      if (idPart === null) {
        if (request.method === "GET") return sendJson(response, 200, await userService.list(url.searchParams)), true;
        if (request.method === "POST") {
          const user = await userService.create(await readJson(request), actor);
          sendJson(response, 201, user, { location: `${BASE}/${user.id}` });
          return true;
        }
        return false;
      }

      if (!isUuid(idPart)) throw notFound("User not found");
      if (request.method === "GET") return sendJson(response, 200, await userService.get(idPart)), true;
      if (request.method === "PATCH") {
        sendJson(response, 200, await userService.update(idPart, await readJson(request), actor));
        return true;
      }
      if (request.method === "DELETE") {
        await userService.deactivate(idPart, actor);
        sendJson(response, 204);
        return true;
      }
      return false;
    } catch (error) {
      sendError(response, error);
      return true;
    }
  };
}
