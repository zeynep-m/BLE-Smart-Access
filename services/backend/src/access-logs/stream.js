// Live log monitoring (SW-T32): GET /api/v1/access-logs/stream, Server-Sent Events for the dashboard.
//   event: ready          data: { connectedAt, lastChangeId } (stream is live from this time on)
//   event: access-log     data: AccessLog                     (a door event was stored)
//   event: risk-update    data: { logId, riskScore }          (a risk score was written, latest score of the event)
//   event: reload         data: { reason: "CURSOR_EXPIRED" | "TOO_MANY_CHANGES" }  (reload the list; stream goes on)
//   event: resync         data: { reason: "LISTENER_LOST" | "EVENT_LOAD_FAILED" }  (events may have been missed;
//                                                             stream closes, reconnect with ?since=)
//   event: session-ended  data: { reason: "TOKEN_EXPIRED" | "ACCESS_REVOKED" }   (stream closes)
// Source: PostgreSQL LISTEN access_log_events (triggers from migration 0009), so events from any backend
// process reach every open stream. Dashboard admin only. EventSource cannot send headers, so the access
// token may also come as ?access_token= on this route only.
// Review of PR #52:
// - The token is checked again before every event is sent and every `recheckMs`, so an admin who is disabled,
//   demoted or whose access was revoked (token_version bump) stops receiving logs at once.
// - If the LISTEN connection drops, every stream gets `resync` and is closed, and new streams get 503 until
//   the listener is back. If a notified row cannot be loaded, every stream gets `resync` too (no event is
//   dropped silently).
// - Recovery (second review of #52): access-log and risk-update events carry the SSE `id:` of their row in
//   live_log_changes (migration 0009). Reconnecting with ?since=<last id> (or the Last-Event-ID header) replays
//   every change after it, so logs uploaded late with an old occurred time and new scores for old logs are not
//   missed. A cursor older than the retention (24 h), or a gap of more than `replayLimit` changes, gets
//   `reload` instead.
// - Third review of #52: change ids are given out at commit, in commit order (deferred trigger + one advisory
//   lock, migration 0009), so a transaction that stays open long cannot get an id below one already delivered.
//   Replayed events pass the same per-event token check as live ones.
// - At token expiry the stream sends `session-ended` and closes. EventSource would retry with the same,
//   expired URL (401), so the dashboard must close it, refresh the token and open a new stream itself.
import { ApiError, tokenInvalid } from "../auth/errors.js";
import { sendError } from "../auth/http.js";
import { bearerToken, requireDashboardAdmin } from "../auth/middleware.js";
import { isUuid } from "../lib/query.js";
import { LOG_SELECT, toApiLog } from "./access-logs.js";

const PATH = "/api/v1/access-logs/stream";
export const CHANNEL = "access_log_events";

const sse = (event, data, id) => `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const KINDS = ["access-log", "risk-update"];
// live_log_changes.change_id as text (bigint, never 0).
const CHANGE_ID = /^[1-9][0-9]{0,17}$/;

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
  replayLimit = 1000,
  retentionMs = 24 * 60 * 60 * 1000,
  log = console,
  now = () => Date.now(),
}) {
  const clients = new Set(); // { response, token, userId, doorId, timers }
  let stopListening = null;
  let starting = null;
  let listening = false;
  let prunedAt = 0;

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

  // Sends a loaded change to a stream, or keeps it until the stream's replay is done.
  function deliver(client, changeId, message) {
    const text = sse(message.event, message.data, changeId);
    if (client.pending) client.pending.push({ changeId, text });
    else client.response.write(text);
  }

  // A change could not be read: every stream may have missed it, so all of them reconnect with ?since=.
  function resyncAll(reason) {
    for (const client of [...clients]) end(client, reason, "resync");
  }

  async function onPayload(payload) {
    if (clients.size === 0) return;
    let change = null;
    try {
      change = JSON.parse(payload);
    } catch {
      // handled below
    }
    if (!change || !CHANGE_ID.test(change.change_id) || !KINDS.includes(change.kind) || !isUuid(change.event_id)) {
      log.error("live log notification is not valid", payload);
      resyncAll("EVENT_LOAD_FAILED");
      return;
    }
    let message;
    try {
      message = await load(change.kind, change.event_id);
    } catch (error) {
      log.error("live log event could not be loaded", error.message);
      resyncAll("EVENT_LOAD_FAILED");
      return;
    }
    if (!message) return; // the row was deleted since
    const targets = [...clients].filter((client) => !client.doorId || client.doorId === message.doorId);
    await Promise.all(targets.map(async (client) => {
      if (await stillAllowed(client)) deliver(client, change.change_id, message);
    }));
  }

  // Deletes changes older than the retention, at most once a minute.
  async function prune() {
    if (now() - prunedAt < 60_000) return;
    prunedAt = now();
    await pool.query("DELETE FROM live_log_changes WHERE changed_at < now() - make_interval(secs => $1)",
      [retentionMs / 1000]).catch((error) => log.error("live log changes could not be pruned", error.message));
  }

  // Sends every change after `since` to one stream, oldest first. Ids are in commit order (migration 0009),
  // so nothing committed later can have an id at or below `since`.
  async function replay(client, since) {
    const { rows } = await pool.query(
      `WITH cursor AS (SELECT 1 FROM live_log_changes WHERE change_id = $1)
       SELECT c.change_id, c.kind, c.ref_id FROM live_log_changes c
       WHERE c.change_id > $1 AND EXISTS (SELECT 1 FROM cursor)
       UNION ALL SELECT NULL, NULL, NULL WHERE NOT EXISTS (SELECT 1 FROM cursor)
       ORDER BY 1 NULLS FIRST LIMIT $2`, // change_id is a bigint: pg returns it as a string
      [since, replayLimit + 1],
    );
    if (rows[0]?.change_id == null) return "CURSOR_EXPIRED"; // pruned, or never existed
    if (rows.length > replayLimit) return "TOO_MANY_CHANGES";
    // One load per row: the newest change of each row is enough, the event carries its current state.
    const latest = new Map();
    for (const row of rows) {
      const key = `${row.kind}:${row.ref_id}`;
      latest.delete(key);
      latest.set(key, row);
    }
    for (const row of latest.values()) {
      if (!clients.has(client)) return null;
      const message = await load(row.kind, row.ref_id);
      if (!message || (client.doorId && client.doorId !== message.doorId)) continue;
      // Same check as a live event: a revoked or expired token ends the stream before the next replayed log.
      if (!(await stillAllowed(client))) return null;
      client.response.write(sse(message.event, message.data, row.change_id));
    }
    client.replayed = new Set(rows.map((row) => row.change_id));
    return null;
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
    const since = url.searchParams.get("since") ?? request.headers["last-event-id"] ?? null;
    if (since !== null && !CHANGE_ID.test(since)) {
      throw new ApiError(400, "VALIDATION_FAILED", "Request is invalid", { details: [{ field: "since", issue: "must be an event id from this stream" }] });
    }
    const mine = [...clients].filter((c) => c.userId === auth.user.id).length;
    if (clients.size >= maxClients || mine >= maxPerUser) {
      throw new ApiError(429, "RATE_LIMITED", "Too many open live log streams", { headers: { "retry-after": "10" } });
    }
    await ensureListening();
    if (!listening) {
      throw new ApiError(503, "SERVICE_UNAVAILABLE", "Live logs are not available right now", { headers: { "retry-after": "5" } });
    }
    await prune();

    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no", // nginx: do not buffer
    });
    // retry: how long EventSource waits before reconnecting.
    response.write(`retry: 3000\n: connected\n\n`);
    const expiresAt = auth.claims.exp * 1000;
    // Live events wait in `pending` until `ready` and the replay are written, so the order stays right.
    const client = { response, token, userId: auth.user.id, doorId, expiresAt, timers: [], pending: [] };
    clients.add(client);
    client.timers.push(setInterval(() => response.write(": ping\n\n"), heartbeatMs));
    // Also check while no events arrive, so a disabled admin's idle stream closes too.
    client.timers.push(setInterval(() => stillAllowed(client), recheckMs));
    client.timers.push(setTimeout(() => end(client, "TOKEN_EXPIRED"), Math.max(expiresAt - now(), 0)));
    request.on("close", () => close(client));
    try {
      // Registered first, so a change written after this query is pushed live (and kept in `pending`).
      const { rows } = await pool.query("SELECT max(change_id)::text AS last FROM live_log_changes");
      if (!clients.has(client)) return; // expired or closed meanwhile
      response.write(sse("ready", { connectedAt: new Date(now()).toISOString(), lastChangeId: rows[0].last }));
      if (since !== null) {
        const reason = await replay(client, since);
        if (reason) response.write(sse("reload", { reason }));
      }
    } catch (error) {
      log.error("live log replay failed", error.message);
      end(client, "EVENT_LOAD_FAILED", "resync");
      return;
    }
    if (!clients.has(client)) return;
    const { pending, replayed } = client;
    client.pending = null;
    for (const item of pending) if (!replayed?.has(item.changeId)) response.write(item.text);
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
