// HTTP routes for /api/v1/auth/* and /.well-known/jwks.json (SW-T4 contract, Auth tag).
import { validationFailed } from "./errors.js";
import { parseCookies, readJson, sendError, sendJson } from "./http.js";
import { requireAuth } from "./middleware.js";
import { REFRESH_TOKEN_SECONDS, toApiUser } from "./service.js";

const COOKIE_NAME = "refresh_token";
const COOKIE_PATH = "/api/v1/auth";

// Dashboard keeps the refresh token in an HttpOnly cookie (SW-T6 section 3).
const refreshCookie = (token) =>
  `${COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Strict; Path=${COOKIE_PATH}; Max-Age=${REFRESH_TOKEN_SECONDS.dashboard}`;
const clearCookie = () => `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=${COOKIE_PATH}; Max-Age=0`;

function sendTokens(response, result, client, setCookie = client === "dashboard") {
  const { refreshToken, ...dashboardResponse } = result;
  sendJson(response, 200, client === "dashboard" ? dashboardResponse : result,
    setCookie ? { "set-cookie": refreshCookie(refreshToken) } : {});
}

// Returns true when the request was an auth route (handled), false otherwise.
export function createAuthRoutes({ authService, serviceTokens, keys }) {
  const routes = {
    "GET /.well-known/jwks.json": async (request, response) => {
      sendJson(response, 200, keys.jwks(), { "cache-control": "public, max-age=600" });
    },

    "POST /api/v1/auth/login": async (request, response) => {
      const body = await readJson(request);
      const result = await authService.login(body);
      sendTokens(response, result, body.client ?? "mobile");
    },

    "POST /api/v1/auth/refresh": async (request, response) => {
      const body = await readJson(request);
      if (body.refreshToken !== undefined && typeof body.refreshToken !== "string") {
        throw validationFailed([{ field: "refreshToken", issue: "must be a string" }]);
      }
      const fromCookie = parseCookies(request.headers.cookie)[COOKIE_NAME];
      const usedCookie = !body.refreshToken && Boolean(fromCookie);
      const { client, ...result } = await authService.refresh(body.refreshToken || fromCookie);
      sendTokens(response, result, client, usedCookie || client === "dashboard");
    },

    "POST /api/v1/auth/logout": async (request, response) => {
      const auth = await requireAuth(request, authService);
      await authService.logout(auth);
      const headers = auth.claims.client === "dashboard" ? { "set-cookie": clearCookie() } : {};
      sendJson(response, 204, undefined, headers);
    },

    // SW-T33: client credentials for CE services (ce-risk, ce-assistant, ce-policy-engine).
    "POST /api/v1/auth/service-token": async (request, response) => {
      if (!serviceTokens) return sendJson(response, 404, { error: { code: "NOT_FOUND", message: "Route not found" } });
      sendJson(response, 200, await serviceTokens.issue(await readJson(request), { source: request.socket.remoteAddress }));
    },

    "GET /api/v1/auth/me": async (request, response) => {
      const auth = await requireAuth(request, authService);
      sendJson(response, 200, toApiUser(auth.user));
    },
  };

  return async function handleAuthRoute(request, response) {
    const path = new URL(request.url, "http://localhost").pathname;
    const handler = routes[`${request.method} ${path}`];
    if (!handler) return false;
    try {
      await handler(request, response);
    } catch (error) {
      sendError(response, error);
    }
    return true;
  };
}
