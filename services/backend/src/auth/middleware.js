// Route guards (SW-T12). Use inside a route handler:
//   const auth = await requireAuth(request, authService);
//   requireRole(auth, "admin");
import { forbidden, tokenInvalid } from "./errors.js";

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
