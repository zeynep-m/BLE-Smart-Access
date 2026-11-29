import { randomUUID } from "node:crypto";
import { ApiError, validationFailed } from "./errors.js";

const MAX_BODY_BYTES = 16 * 1024;

export async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new ApiError(413, "VALIDATION_FAILED", "Request body is too large");
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("not an object");
    }
    return value;
  } catch {
    throw validationFailed([{ field: "body", issue: "must be a JSON object" }]);
  }
}

export function sendJson(response, status, body, headers = {}) {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...headers,
  });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

export function sendError(response, error) {
  const requestId = randomUUID();
  if (!(error instanceof ApiError)) {
    console.error(`[${requestId}]`, error);
    error = new ApiError(500, "INTERNAL_ERROR", "Unexpected server error");
  }
  const body = { error: { code: error.code, message: error.message, requestId } };
  if (error.details) body.error.details = error.details;
  sendJson(response, error.status, body, error.headers);
}

export function parseCookies(header = "") {
  const cookies = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index > 0) cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return cookies;
}
