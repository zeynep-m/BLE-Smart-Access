// One place to build the auth pieces for server.js.
import { loadJwtKeysFromEnv } from "./jwt.js";
import { createAuthRoutes } from "./routes.js";
import { createAuthService } from "./service.js";
import { createMemoryServiceClientStore, createServiceTokenService } from "./service-clients.js";

export { requireAdminOrService, requireAuth, requireDashboardAdmin, requireRole, requireService } from "./middleware.js";

// serviceStore: service_clients (SW-T33). Without one, no service can get a token.
export function createAuth({ store, serviceStore = createMemoryServiceClientStore(), keys = loadJwtKeysFromEnv(), now } = {}) {
  const authService = createAuthService({ store, keys, now });
  const serviceTokens = createServiceTokenService({ store: serviceStore, keys, now });
  return { authService, serviceTokens, keys, handleAuthRoute: createAuthRoutes({ authService, serviceTokens, keys }) };
}
