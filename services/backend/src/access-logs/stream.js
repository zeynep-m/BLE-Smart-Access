// Live log monitoring (SW-T32): GET /api/v1/access-logs/stream, Server-Sent Events for the dashboard.
//   event: access-log   data: AccessLog                  (a door event was stored)
//   event: risk-update  data: { logId, riskScore }       (a risk score was written, latest score of the event)
// Source: PostgreSQL LISTEN access_log_events (triggers from migration 0009), so events from any backend
// process reach every open stream. Dashboard admin only. EventSource cannot send headers, so the access
// token may also come as ?access_token= on this route only. The stream closes when the token expires;
// the dashboard reconnects with a fresh token (EventSource does this by itself after the server closes).
import { ApiError, tokenInvalid } from "../auth/errors.js";
import { sendError } from "../auth/http.js";
import { bearerToken, requireDashboardAdmin } from "../auth/middleware.js";
import { isUuid } from "../lib/query.js";
import { LOG_SELECT, toApiLog } from "./access-logs.js";

const PATH = "/api/v1/access-logs/stream";
export const CHANNEL = "access_log_events";

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

// listen(onPayload) -> Promise<stop()>. Default: one dedicated pool client with LISTEN, reconnecting on error.
export function pgListener(pool, { retryMs = 2000, log = console } = {}) {
  return async function listen(onPayload) {
    let client = null;
    let stopped = false;
    let retry = null;
    const connect = async () => {
      try {
        client = await pool.connect();
        client.on("notification", (message) => message.channel === CHANNEL && onPayload(message.payload));
        client.on("error", (error) => {
          log.error("live log listener lost its connection", error.message);
          client?.release(true);
          client = null;
          if (!stopped) retry = setTimeout(connect, retryMs);
        });
        await client.query(`LISTEN ${CHANNEL}`);
      } catch (error) {
        log.error("live log listener could not connect", error.message);
        client?.release(true);
        client = null;
        if (!stopped) retry = setTimeout(connect, retryMs);
      }
    };
    await connect();
    return async () => {
      stopped = true;
      clearTimeout(retry);
      if (client) {
        await client.query(`UNLISTEN ${CHANNEL}`).catch(() => {});
        client.release();
      }
    };
  };
}

export function createLogStream({
  pool,
  authService,
  listen = pgListener(pool),
  heartbeatMs = 25_000,
  maxClients = 100,
  maxPerUser = 5,
  now = () => Date.now(),
}) {
  const clients = new Set(); // { response, userId, doorId, timers }
  let stopListening = null;
  let starting = null;

  async function load(kind, eventId) {
    if (kind === "access-log") {
      const { rows } = await pool.query(`${LOG_SELECT} WHERE l.event_id = $1`, [eventId]);
      return rows[0] && { doorId: rows[0].door_id, event: "access-log", data: toApiLog(rows[0]) };
    }
    const { rows } = await pool.query(
      `SELECT e.door_id, e.device_sequence, (to_jsonb(d) -> 'ble_id')::bigint AS door_ble_id,
              (SELECT score FROM risk_scores r WHERE r.event_id = e.event_id
               ORDER BY r.scored_at DESC, r.received_at DESC LIMIT 1) AS score
       FROM access_events e JOIN doors d ON d.door_id = e.door_id WHERE e.event_id = $1`,
      [eventId],
    );
    const row = rows[0];
    return row && {
      doorId: row.door_id,
      event: "risk-update",
      data: { logId: `door-${row.door_ble_id}-${row.device_sequence}`, riskScore: row.score == null ? null : Number(row.score) },
    };
  }

  async function onPayload(payload) {
    if (clients.size === 0) return;
    try {
      const { kind, event_id: eventId } = JSON.parse(payload);
      if (!["access-log", "risk-update"].includes(kind) || !isUuid(eventId)) return;
      const message = await load(kind, eventId);
      if (!message) return;
      const text = sse(message.event, message.data);
      for (const client of clients) {
        if (!client.doorId || client.doorId === message.doorId) client.response.write(text);
      }
    } catch (error) {
      console.error("live log event failed", error.message);
    }
  }

  function ensureListening() {
    starting ??= listen(onPayload).then((stop) => {
      stopListening = stop;
    });
    return starting;
  }

  function close(client) {
    if (!clients.delete(client)) return;
    for (const timer of client.timers) clearTimeout(timer), clearInterval(timer);
    client.response.end();
  }

  async function handle(request, response, url) {
    if (request.method !== "GET") throw new ApiError(405, "METHOD_NOT_ALLOWED", "Use GET");
    const token = bearerToken(request) ?? url.searchParams.get("access_token");
    if (!token) throw tokenInvalid("Missing bearer token");
    const auth = await authService.authenticate(token);
    requireDashboardAdmin(auth);
    const doorId = url.searchParams.get("doorId");
    if (doorId !== null && !isUuid(doorId)) {
      throw new ApiError(400, "VALIDATION_FAILED", "Request is invalid", { details: [{ field: "doorId", issue: "must be a UUID" }] });
    }
    const mine = [...clients].filter((c) => c.userId === auth.user.id).length;
    if (clients.size >= maxClients || mine >= maxPerUser) {
      throw new ApiError(429, "RATE_LIMITED", "Too many open live log streams", { headers: { "retry-after": "10" } });
    }
    await ensureListening();

    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no", // nginx: do not buffer
    });
    // retry: how long EventSource waits before reconnecting.
    response.write(`retry: 3000\n: connected\n\n`);
    const client = { response, userId: auth.user.id, doorId, timers: [] };
    clients.add(client);
    client.timers.push(setInterval(() => response.write(": ping\n\n"), heartbeatMs));
    // End the stream when the access token expires, so a disabled admin stops receiving logs.
    const msLeft = auth.claims.exp * 1000 - now();
    client.timers.push(setTimeout(() => close(client), Math.max(msLeft, 0)));
    request.on("close", () => close(client));
  }

  return {
    clients,
    async handleStreamRoute(request, response) {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname.replace(/\/$/, "") !== PATH) return false;
      try {
        await handle(request, response, url);
      } catch (error) {
        if (!response.headersSent) sendError(response, error);
        else response.end();
      }
      return true;
    },
    async stop() {
      for (const client of [...clients]) close(client);
      if (starting) await starting;
      await stopListening?.();
    },
  };
}
