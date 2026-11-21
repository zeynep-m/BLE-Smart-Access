// One place to build the auth pieces for server.js.
import { loadJwtKeysFromEnv } from "./jwt.js";
import { createAuthRoutes } from "./routes.js";
import { createAuthService } from "./service.js";

export { requireAuth, requireDashboardAdmin, requireRole } from "./middleware.js";

export function createAuth({ store, keys = loadJwtKeysFromEnv(), now } = {}) {
  const authService = createAuthService({ store, keys, now });
  return { authService, keys, handleAuthRoute: createAuthRoutes({ authService, keys }) };
}
