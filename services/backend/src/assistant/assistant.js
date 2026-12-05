// Read-only access-log assistant (CE-T14/15/19, contract: POST /api/v1/assistant/query).
// The backend checks the dashboard admin, then forwards the question to the CE assistant service
// (POST {CE_ASSISTANT_URL}/internal/v1/assistant/ask, X-Internal-Token) with the admin's identity.
// The assistant reads logs itself with its own ce-assistant service token (logs:read only), so it has
// no write or actuation path through the backend.
import { ApiError, validationFailed } from "../auth/errors.js";
import { readJson, sendError, sendJson } from "../auth/http.js";
import { requireAuth, requireDashboardAdmin } from "../auth/middleware.js";
import { isUuid } from "../lib/query.js";

const PATH = "/api/v1/assistant/query";
const ASK_PATH = "/internal/v1/assistant/ask";
// Gemini can be slow; the dashboard shows a spinner meanwhile.
export const ASK_TIMEOUT_MS = 30_000;
// LLM calls cost money and time: per admin.
export const QUERY_LIMIT = { max: 10, windowMs: 60_000 };
// The assistant accepts the roles admin and security. Only dashboard admins reach this route.
const ASSISTANT_ROLE = { admin: "admin" };

export const assistantUnavailable = () =>
  new ApiError(503, "SERVICE_UNAVAILABLE", "Assistant is unavailable, please try again later");

function validate(body) {
  const details = [];
  const { question, conversationId } = body;
  for (const key of Object.keys(body)) {
    if (!["question", "conversationId"].includes(key)) details.push({ field: key, issue: "unknown field" });
  }
  const text = typeof question === "string" ? question.trim() : "";
  if (text.length < 1 || text.length > 1000) details.push({ field: "question", issue: "must be 1 to 1000 characters" });
  if (conversationId !== undefined && !isUuid(conversationId)) {
    details.push({ field: "conversationId", issue: "must be a UUID" });
  }
  if (details.length) throw validationFailed(details);
  return { question: text, conversationId };
}

// Keeps only the contract fields; anything malformed means the service is not working as agreed.
function toAnswer(body) {
  const ok =
    body && typeof body.answer === "string" && isUuid(body.conversationId) &&
    (body.functionsUsed === undefined || (Array.isArray(body.functionsUsed) && body.functionsUsed.every((f) => typeof f === "string"))) &&
    (body.data === undefined || body.data === null ||
      (Array.isArray(body.data) && body.data.every((row) => row !== null && typeof row === "object" && !Array.isArray(row)))) &&
    // Optional, but when present it must be a boolean: a malformed value is rejected, not dropped (review of #55).
    (body.grounded === undefined || typeof body.grounded === "boolean");
  if (!ok) return null;
  const answer = {
    answer: body.answer,
    conversationId: body.conversationId,
    functionsUsed: body.functionsUsed ?? [],
    data: body.data ?? [],
  };
  // Extra field from the assistant: false = the answer is not backed by function results (show a warning).
  if (body.grounded !== undefined) answer.grounded = body.grounded;
  return answer;
}

export function createAssistantClient({
  baseUrl = process.env.CE_ASSISTANT_URL,
  token = process.env.CE_INTERNAL_TOKEN,
  fetchImpl = globalThis.fetch,
  timeoutMs = ASK_TIMEOUT_MS,
  log = console,
} = {}) {
  return async function ask(payload) {
    if (!baseUrl || !token) throw assistantUnavailable();
    let response;
    try {
      response = await fetchImpl(new URL(ASK_PATH, baseUrl), {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-token": token },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      log.error("assistant service unreachable", error.message);
      throw assistantUnavailable();
    }
    const body = await response.json().catch(() => null);
    if (response.ok) {
      const answer = toAnswer(body);
      if (answer) return answer;
      log.error("assistant answered outside the contract");
      throw assistantUnavailable();
    }
    // 401: our CE_INTERNAL_TOKEN is wrong; 422: our request did not match theirs. Both are our setup, not the
    // admin's input, so the admin sees "unavailable" and the log says why.
    log.error(`assistant service answered ${response.status}`, JSON.stringify(body)?.slice(0, 500));
    throw assistantUnavailable();
  };
}

export function createRateLimiter({ max, windowMs }, message, now = () => Date.now()) {
  const hits = new Map();
  return function check(key) {
    const at = now();
    const recent = (hits.get(key) ?? []).filter((t) => at - t < windowMs);
    if (recent.length >= max) {
      hits.set(key, recent);
      const retryAfter = Math.max(Math.ceil((recent[0] + windowMs - at) / 1000), 1);
      throw new ApiError(429, "RATE_LIMITED", message, { headers: { "retry-after": String(retryAfter) } });
    }
    recent.push(at);
    hits.set(key, recent);
  };
}

export function createAssistantRoutes({
  authService,
  ask = createAssistantClient(),
  limit = createRateLimiter(QUERY_LIMIT, "Too many assistant questions, try again in a minute"),
}) {
  return async function handleAssistantRoute(request, response) {
    const path = new URL(request.url, "http://localhost").pathname.replace(/\/$/, "");
    if (path !== PATH || request.method !== "POST") return false;
    try {
      const auth = await requireAuth(request, authService);
      requireDashboardAdmin(auth);
      const { question, conversationId } = validate(await readJson(request));
      limit(auth.user.id);
      const answer = await ask({
        question,
        ...(conversationId ? { conversationId } : {}),
        user: { id: auth.user.id, role: ASSISTANT_ROLE[auth.claims.role] },
      });
      sendJson(response, 200, answer);
    } catch (error) {
      sendError(response, error);
    }
    return true;
  };
}
