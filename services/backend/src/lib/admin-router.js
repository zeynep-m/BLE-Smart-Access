// Router for admin resources: /api/v1/<name> and /api/v1/<name>/<id>[/<action>].
// Every route needs an admin token issued to the dashboard (SW-T6).
import { notFound } from "../auth/errors.js";
import { readJson, sendError, sendJson } from "../auth/http.js";
import { requireAdminOrService } from "../auth/middleware.js";

// handlers: { list, create, get, update, remove, actions: { review: fn } }
// Each handler returns { status, body, headers }.
// readScope (optional): CE service tokens with this scope may also call the GET routes (SW-T33).
// Handlers then get actor = null and service = { id, scopes }.
export function createAdminRouter({ authService, serviceTokens, readScope, base, isId, handlers }) {
  return async function handle(request, response) {
    const url = new URL(request.url, "http://localhost");
    const path = url.pathname.replace(/\/$/, "");
    if (path !== base && !path.startsWith(`${base}/`)) return false;
    const parts = path === base ? [] : path.slice(base.length + 1).split("/");
    if (parts.length > 2) return false;
    const [id, action] = parts;

    const handler =
      parts.length === 0
        ? { GET: handlers.list, POST: handlers.create }[request.method]
        : parts.length === 1
          ? { GET: handlers.get, PATCH: handlers.update, DELETE: handlers.remove }[request.method]
          : request.method === "POST"
            ? handlers.actions?.[action]
            : undefined;
    if (!handler) return false;

    try {
      const scope = request.method === "GET" ? readScope : undefined;
      const auth = await requireAdminOrService(request, { authService, serviceTokens }, scope);
      if (id !== undefined && !isId(id)) throw notFound();
      const body = ["POST", "PATCH"].includes(request.method) ? await readJson(request) : undefined;
      const result = await handler({ id, body, query: url.searchParams,
        actor: auth.kind === "user" ? auth.user : null,
        service: auth.kind === "service" ? auth.client : undefined,
      });
      sendJson(response, result.status ?? 200, result.body, result.headers);
    } catch (error) {
      sendError(response, error);
    }
    return true;
  };
}
