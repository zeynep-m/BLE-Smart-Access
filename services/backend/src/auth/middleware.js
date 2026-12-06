// Route guards (SW-T12). Use inside a route handler:
//   const auth = await requireAuth(request, authService);
//   requireRole(auth, "admin");
import { forbidden, tokenInvalid } from "./errors.js";
import { looksLikeServiceToken } from "./service-clients.js";

export function bearerToken(request) {
  const header = request.headers.authorization ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match ? match[1] : null;
}

export async function requireAuth(request, authService) {
  const token = bearerToken(request);
  if (!token) throw tokenInvalid("Missing bearer token");
  return authService.authenticate(token);
}

export function requireRole(auth, role) {
  if (auth.claims.role !== role) throw forbidden();
}

// Dashboard-only routes: admin role and a token issued to the dashboard client.
export function requireDashboardAdmin(auth) {
  if (auth.claims.role !== "admin" || auth.claims.client !== "dashboard") throw forbidden();
}

// CE service routes (SW-T33): a service token from /auth/service-token that carries `scope`.
export async function requireService(request, serviceTokens, scope) {
  const token = bearerToken(request);
  if (!token) throw tokenInvalid("Missing bearer token");
  return serviceTokens.authenticate(token, scope);
}

// Routes open to the dashboard admin and to CE services with `scope` (e.g. GET /access-logs with logs:read).
// Returns { kind: "user", user, claims } or { kind: "service", client, claims }.
export async function requireAdminOrService(request, { authService, serviceTokens }, scope) {
  const token = bearerToken(request);
  if (!token) throw tokenInvalid("Missing bearer token");
  if (scope && serviceTokens && looksLikeServiceToken(token)) {
    return { kind: "service", ...(await serviceTokens.authenticate(token, scope)) };
  }
  const auth = await authService.authenticate(token);
  requireDashboardAdmin(auth);
  return { kind: "user", ...auth };
}
