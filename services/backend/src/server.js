import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import jwt from "jsonwebtoken";
import {
  decodeCursor,
  listNotifications,
  markNotificationRead,
  markNotificationsRead,
} from "./notifications.js";

const port = Number(process.env.PORT ?? 3000);
const apiPrefix = "/api/v1";
const jwtSecret = process.env.JWT_SECRET;
const pool = new Pool({
  host: process.env.POSTGRES_HOST,
  port: process.env.POSTGRES_PORT ? Number(process.env.POSTGRES_PORT) : undefined,
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
});

function writeJson(response, status, body, requestId) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "x-request-id": requestId,
  });
  response.end(JSON.stringify(body));
}

function errorResponse(response, status, code, message, requestId) {
  writeJson(response, status, {
    error: { code, message, requestId },
  }, requestId);
}

function requestId(request) {
  return request.headers["x-request-id"]?.toString() || randomUUID();
}

function authenticate(request) {
  if (!jwtSecret) return { error: ["INTERNAL_ERROR", "JWT_SECRET is not configured"] };
  const value = request.headers.authorization;
  if (!value?.startsWith("Bearer ")) return { error: ["TOKEN_INVALID", "Bearer token required"] };
  try {
    const claims = jwt.verify(value.slice(7), jwtSecret);
    if (typeof claims !== "object" || typeof claims.sub !== "string" || !isUuid(claims.sub)) {
      return { error: ["TOKEN_INVALID", "Token subject is required"] };
    }
    return { userId: claims.sub };
  } catch (error) {
    const code = error.name === "TokenExpiredError" ? "TOKEN_EXPIRED" : "TOKEN_INVALID";
    return { error: [code, "Token is not valid"] };
  }
}

function parseLimit(value) {
  const limit = Number(value ?? 50);
  return Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : null;
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 100_000) reject(new Error("request body too large"));
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

async function handleRequest(request, response) {
  const id = requestId(request);
  const url = new URL(request.url ?? "/", "http://localhost");
  if (request.method === "GET" && url.pathname === "/health") {
    writeJson(response, 200, { status: "ok" }, id);
    return;
  }
  if (!url.pathname.startsWith(apiPrefix)) {
    errorResponse(response, 404, "NOT_FOUND", "Route not found", id);
    return;
  }
  const auth = authenticate(request);
  if (auth.error) {
    errorResponse(response, auth.error[0] === "INTERNAL_ERROR" ? 500 : 401, auth.error[0], auth.error[1], id);
    return;
  }
  try {
    if (request.method === "GET" && url.pathname === `${apiPrefix}/me/notifications`) {
      const limit = parseLimit(url.searchParams.get("limit"));
      const cursor = decodeCursor(url.searchParams.get("cursor"));
      const unreadValue = url.searchParams.get("unread") ?? "false";
      if (!limit || (url.searchParams.has("cursor") && !cursor) || !["true", "false"].includes(unreadValue)) {
        errorResponse(response, 400, "VALIDATION_FAILED", "Invalid notification query", id);
        return;
      }
      const result = await listNotifications(pool, auth.userId, {
        limit,
        cursor,
        unread: unreadValue === "true",
      });
      writeJson(response, 200, result, id);
      return;
    }
    const singleMatch = url.pathname.match(new RegExp(`^${apiPrefix}/me/notifications/([^/]+)/read$`));
    if (request.method === "POST" && singleMatch) {
      if (!isUuid(singleMatch[1])) {
        errorResponse(response, 400, "VALIDATION_FAILED", "Invalid notification ID", id);
        return;
      }
      const notification = await markNotificationRead(pool, auth.userId, singleMatch[1]);
      if (!notification) {
        errorResponse(response, 404, "NOT_FOUND", "Notification not found", id);
        return;
      }
      writeJson(response, 200, notification, id);
      return;
    }
    if (request.method === "POST" && url.pathname === `${apiPrefix}/me/notifications/read`) {
      let body;
      try {
        body = JSON.parse(await readBody(request));
      } catch {
        errorResponse(response, 400, "VALIDATION_FAILED", "Invalid JSON body", id);
        return;
      }
      const ids = body?.notificationIds;
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 ||
          new Set(ids).size !== ids.length || ids.some((value) => typeof value !== "string" || !isUuid(value))) {
        errorResponse(response, 400, "VALIDATION_FAILED", "notificationIds must contain 1-100 unique UUIDs", id);
        return;
      }
      writeJson(response, 200, await markNotificationsRead(pool, auth.userId, ids), id);
      return;
    }
    errorResponse(response, 404, "NOT_FOUND", "Route not found", id);
  } catch (error) {
    console.error("Request failed", { requestId: id, error });
    errorResponse(response, 500, "INTERNAL_ERROR", "Internal server error", id);
  }
}

const server = createServer((request, response) => {
  void handleRequest(request, response);
});

server.listen(port, () => {
  console.log(`Backend listening on http://localhost:${port}`);
});
