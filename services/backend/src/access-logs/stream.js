// Live log monitoring (SW-T32): GET /api/v1/access-logs/stream, Server-Sent Events for the dashboard.
//   event: ready          data: { connectedAt }               (stream is live from this time on)
//   event: access-log     data: AccessLog                     (a door event was stored)
//   event: risk-update    data: { logId, riskScore }          (a risk score was written, latest score of the event)
//   event: resync         data: { reason: "LISTENER_LOST" }   (events may have been missed; stream closes)
//   event: session-ended  data: { reason: "TOKEN_EXPIRED" | "ACCESS_REVOKED" }   (stream closes)
// Source: PostgreSQL LISTEN access_log_events (triggers from migration 0009), so events from any backend
// process reach every open stream. Dashboard admin only. EventSource cannot send headers, so the access
// token may also come as ?access_token= on this route only.
// Review of PR #52:
// - The token is checked again before every event is sent and every `recheckMs`, so an admin who is disabled,
//   demoted or whose access was revoked (token_version bump) stops receiving logs at once.
// - If the LISTEN connection drops, every stream gets `resync` and is closed, and new streams get 503 until
//   the listener is back. The dashboard reconnects and reloads GET /access-logs from its last seen log.
// - At token expiry the stream sends `session-ended` and closes. EventSource would retry with the same,
//   expired URL (401), so the dashboard must close it, refresh the token and open a new stream itself.
import { ApiError, tokenInvalid } from "../auth/errors.js";
import { sendError } from "../auth/http.js";
import { bearerToken, requireDashboardAdmin } from "../auth/middleware.js";
import { isUuid } from "../lib/query.js";
import { LOG_SELECT, toApiLog } from "./access-logs.js";

const PATH = "/api/v1/access-logs/stream";
export const CHANNEL = "access_log_events";

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

// listen(onPayload, { onReady, onLost }) -> Promise<stop()>. Default: one dedicated pool client with LISTEN,
// reconnecting on error. onReady runs each time LISTEN is active, onLost each time the connection drops.
export function pgListener(pool, { retryMs = 2000, log = console } = {}) {
  return async function listen(onPayload, { onReady = () => {}, onLost = () => {} } = {}) {
    let client = null;
    let stopped = false;
    let retry = null;
    const lost = (current, message) => {
      if (client !== current) return; // already handled ("error" and "end" can both fire)
      log.error("live log listener lost its connection", message);
      client = null;
      current.release(true);
      onLost();
      if (!stopped) retry = setTimeout(connect, retryMs);
    };
    const connect = async () => {
      let current = null;
      try {
        current = await pool.connect();
        client = current;
        current.on("notification", (message) => message.channel === CHANNEL && onPayload(message.payload));
        current.on("error", (error) => lost(current, error.message));
        current.on("end", () => lost(current, "connection ended"));
        await current.query(`LISTEN ${CHANNEL}`);
        if (client === current) onReady();
      } catch (error) {
        if (current && client === current) {
          lost(current, error.message);
          return;
        }
        log.error("live log listener could not connect", error.message);
        if (!stopped) retry = setTimeout(connect, retryMs);
      }
    };
    await connect();
    return async () => {
      stopped = true;
      clearTimeout(retry);
      const current = client;
      client = null;
      if (current) {
        await current.query(`UNLISTEN ${CHANNEL}`).catch(() => {});
        current.release();
      }
    };
  };
}

export function createLogStream({
  pool,
  authService,
  listen = pgListener(pool),
  heartbeatMs = 25_000,
  recheckMs = 10_000,
  maxClients = 100,
  maxPerUser = 5,
  now = () => Date.now(),
}) {
  const clients = new Set(); // { response, token, userId, doorId, timers }
  let stopListening = null;
  let starting = null;
  let listening = false;

  // Is this stream's token still a valid dashboard admin token? Ends the stream if not.
  async function stillAllowed(client) {
    if (!clients.has(client)) return false;
    try {
      const auth = await authService.authenticate(client.token);
      requireDashboardAdmin(auth);
      if (auth.user.id !== client.userId) throw tokenInvalid();
      return clients.has(client);
    } catch {
      end(client, client.expiresAt <= now() ? "TOKEN_EXPIRED" : "ACCESS_REVOKED");
      return false;
    }
  }

  async function load(kind, eventId) {
    if (kind === "access-log") {
      const { rows } = await pool.query(`${LOG_SELECT} WHERE e.event_id = $1`, [eventId]);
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
      data: { logId: `evt-${eventId}`, riskScore: row.score == null ? null : Number(row.score) },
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
      const targets = [...clients].filter((client) => !client.doorId || client.doorId === message.doorId);
      await Promise.all(targets.map(async (client) => {
        if (await stillAllowed(client)) client.response.write(text);
      }));
    } catch (error) {
      console.error("live log event failed", error.message);
    }
  }

  function ensureListening() {
    starting ??= listen(onPayload, {
      onReady: () => {
        listening = true;
      },
      onLost: () => {
        listening = false;
        // Events stored while the listener is down are never pushed: tell every stream to reload.
        for (const client of [...clients]) end(client, "LISTENER_LOST", "resync");
      },
    }).then((stop) => {
      stopListening = stop;
    });
    return starting;
  }

  function close(client) {
    if (!clients.delete(client)) return;
    for (const timer of client.timers) clearTimeout(timer), clearInterval(timer);
    client.response.end();
  }

  // Tells the dashboard why the stream ends, then closes it.
  function end(client, reason, event = "session-ended") {
    if (!clients.has(client)) return;
    client.response.write(sse(event, { reason }));
    close(client);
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
    if (!listening) {
      throw new ApiError(503, "SERVICE_UNAVAILABLE", "Live logs are not available right now", { headers: { "retry-after": "5" } });
    }

    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no", // nginx: do not buffer
    });
    // retry: how long EventSource waits before reconnecting.
    response.write(`retry: 3000\n: connected\n\n`);
    response.write(sse("ready", { connectedAt: new Date(now()).toISOString() }));
    const expiresAt = auth.claims.exp * 1000;
    const client = { response, token, userId: auth.user.id, doorId, expiresAt, timers: [] };
    clients.add(client);
    client.timers.push(setInterval(() => response.write(": ping\n\n"), heartbeatMs));
    // Also check while no events arrive, so a disabled admin's idle stream closes too.
    client.timers.push(setInterval(() => stillAllowed(client), recheckMs));
    client.timers.push(setTimeout(() => end(client, "TOKEN_EXPIRED"), Math.max(expiresAt - now(), 0)));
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
