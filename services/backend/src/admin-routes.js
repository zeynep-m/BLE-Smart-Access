// Wires the admin resources (SW-T10) into one handler for server.js.
import { createAccessLogHandlers, isLogId } from "./access-logs/access-logs.js";
import { createDoorHandlers, isDoorId } from "./doors/doors.js";
import { createDashboardHandlers } from "./dashboard.js";
import { createAdminRouter } from "./lib/admin-router.js";
import { createPermissionHandlers, isPermissionId } from "./permissions/permissions.js";

export function createAdminRoutes({ authService, serviceTokens, pool }) {
  const routers = [
    createAdminRouter({ authService, base: "/api/v1/dashboard/summary", handlers: createDashboardHandlers({ pool }) }),
    createAdminRouter({ authService, base: "/api/v1/doors", isId: isDoorId, handlers: createDoorHandlers({ pool }) }),
    createAdminRouter({
      authService,
      base: "/api/v1/permissions",
      isId: isPermissionId,
      handlers: createPermissionHandlers({ pool }),
    }),
    createAdminRouter({
      authService,
      // CE analytics / risk read logs with a service token (SW-T33).
      serviceTokens,
      readScope: "logs:read",
      base: "/api/v1/access-logs",
      isId: isLogId,
      handlers: createAccessLogHandlers({ pool }),
    }),
  ];
  return async function handleAdminRoute(request, response) {
    for (const router of routers) {
      if (await router(request, response)) return true;
    }
    return false;
  };
}
