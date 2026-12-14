# Backend API

Planned Node.js service with PostgreSQL persistence and the only public application API. It owns user, door, permission, session, access-event, and dashboard APIs, and orchestrates access requests to the private CE policy service.

The backend validates the app session, forwards the door challenge and request context to CE, and returns the CE decision/ticket to the app. Keep allow/deny rules and ticket issuance in one authoritative CE policy boundary; do not duplicate them in route handlers. The backend is the only component that should access the application database directly.

The SW-T9 notification routes require a local `JWT_SECRET` and a bearer token whose `sub` claim is the authenticated user's UUID. Notifications are always scoped to that user. Notification creation is an internal service operation; clients cannot create notifications.

## Toolchain

- Backend: Node.js with JavaScript; Node.js v24.21.0 and npm 11.19.0.

## Development commands

From this directory:

```sh
npm install
npm start
npm test
npm run lint
```

The health endpoint is available at `http://localhost:3000/health`.

## Access-log query measurement

On an isolated PostgreSQL 18 instance, 100,000 synthetic door events and
100,000 synthetic credential decisions were generated across 100 users and 20
doors, with no risk scores. With the new ordering indexes present, the original
first-page query (51 rows, including the next-page sentinel) took 45,027 ms
unfiltered and 609 ms filtered to one user in `EXPLAIN (ANALYZE, BUFFERS)`.
The page-first query was measured five times after `ANALYZE`: the unfiltered
median was 31.0 ms (25.7–33.7 ms); the user-filtered median was 36.1 ms
(32.1–53.1 ms). The unfiltered plan uses a `Merge Append` of the event and
decision ordering indexes, fetches the page before risk-score and display-name
lookups, and read 114 shared buffers; the original query hit 203,837.

These are local synthetic database execution times, not API latency, a stress
test, or a production target. A previous one-off measurement recorded 2,972 ms
and 55 ms for the original query; that result was not reproduced in this
separately seeded scratch instance, so compare only the matched before/after
measurements above.

A separate `minRiskScore=0.8` query-only measurement used 100,000 events,
100,000 decisions and 220,000 scores (one score per log, with 10% of logs
rescored). Over three runs, the original score-first query had a median of
1,658.8 ms; the source-ordered query, which checks each row's latest score and
stops each source after enough matches, had a median of 1.8 ms. In this dataset,
the new plan used both access-log ordering indexes and needed only 57 latest
score lookups to produce the first 51 qualifying rows. This is a query-plan
comparison for this threshold and score distribution, not an API latency or a
general performance guarantee. There is no index on `score`, so every scanned
row still needs one latest-score lookup: when few rows qualify (a very high
threshold or sparse scores), the query scans many rows and the gain shrinks
toward the cost of the original query.

PostgreSQL-backed tests cover the API shape, filters, latest scores (including
an older high score followed by a newer low score), and keyset cursor ordering
across tied timestamps.

## Local database

From the repository root, copy `.env.example` to `.env`, then run:

```sh
cp .env.example .env
docker compose up -d db
```

This starts local PostgreSQL 18 in Docker. The database listens on port `5432`
inside the container and is published as `localhost:55432` on the host. The
separate host port avoids conflicts with another PostgreSQL installation on
macOS. The backend's `POSTGRES_HOST` and `POSTGRES_PORT` should therefore be
`127.0.0.1` and `55432` when the backend runs directly on the host. Services
running inside the Compose network should use `db:5432`.

The credentials in `.env.example` are for throwaway local development only. Do
not use them for a shared or deployed database, and do not commit `.env`.

The migrations are [0001_initial_schema.sql](migrations/0001_initial_schema.sql), [0002_notifications.sql](migrations/0002_notifications.sql), [0003_ble_ids_and_active_device.sql](migrations/0003_ble_ids_and_active_device.sql), [0004_auth_credentials.sql](migrations/0004_auth_credentials.sql), [0005_door_settings.sql](migrations/0005_door_settings.sql) and any later files in [migrations](migrations). The third migration is the SW-T3 follow-up required by the SW-T4 contract: it assigns immutable BLE IDs to users and doors and permits at most one active device per door. 0004 adds password login and refresh tokens, and 0005 adds the door settings. Compose applies all of them in number order on an empty volume, then loads `database/seed.sql`; `src/compose-init.test.js` checks that every migration is mounted. PostgreSQL runs these files only when the volume is first created, so after pulling a new migration run `docker compose down -v` and `docker compose up -d db` again. Execute the files by hand, in number order, only if you are not using the Compose initialization mount. Verify the result with:

```sql
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
ORDER BY table_name;
```

To sign in locally, give a seed user a password (with the `POSTGRES_*` values from `.env`), then start the backend:

```sh
node src/auth/set-password.js user001@example.test "a long local password"
npm start
```

## CE service clients (SW-T33)

CE services get backend tokens from `POST /api/v1/auth/service-token` with a client id and secret. Create
(or replace) a secret with the `POSTGRES_*` values from `.env`; it is printed once and only its scrypt hash is stored:

```sh
node src/auth/set-service-secret.js ce-assistant   # or ce-risk, ce-policy-engine
node src/auth/set-service-secret.js ce-risk --disable
```

Give it to the CE service through its environment, never commit it:

| CE service | `CE_CLIENT_ID` | `CE_CLIENT_SECRET` | also |
| --- | --- | --- | --- |
| Analytics assistant (`services/analytics-assistant`, API) | `ce-assistant` (default) | secret printed for `ce-assistant` | `CE_BACKEND_URL` |
| Risk score job (`ce_analytics.score_job`) | `ce-risk` (default) | secret printed for `ce-risk` | `CE_BACKEND_URL` |

These are the names the CE code reads (`ce_analytics/api.py`, `score_job.py`, `contracts/api/ce-analytics-internal.md`).
Replacing a secret or disabling a client stops tokens already issued at once. Five wrong secrets from one
address lock that address (not the client) for 15 minutes, so a wrong caller cannot lock the real service out.

The SW-T9 notification migration adds storage for recipient-scoped, read-state notifications. API routes and payloads remain governed by the SW-T4 contract. To stop the local database, run `docker compose down`; to erase local data and start fresh, run `docker compose down -v`. If the database password in `.env` changes after the database has been initialized, recreate the local volume with `docker compose down -v` before starting it again.

The notification endpoints are:

- `GET /api/v1/me/notifications?limit=50&cursor=...&unread=true`
- `POST /api/v1/me/notifications/:notificationId/read`
- `POST /api/v1/me/notifications/read`

They return the SW-T4 notification shapes and use cursor pagination. Shared or demo deployments must use HTTPS; the local development server uses plain HTTP.

`GET /api/v1/dashboard/summary?from=...&to=...` requires a dashboard-admin
token and RFC 3339 timestamps defining a half-open range of at most 48 hours.
It returns counts of active users, active doors, currently valid active grants,
and access-log records (including granted and denied counts) in that range.
Records combine credential decisions and door events, not unique attempts or
confirmed unlocks. Grant counts do not evaluate schedules or access policy.

## Database performance

On 2026-12-09, an isolated PostgreSQL 18 instance was initialized with the
project migrations and synthetic seed, then populated with 100,000 synthetic
access events and 100,000 synthetic decisions. A single `EXPLAIN (ANALYZE,
BUFFERS)` of the dashboard summary query over a 24-hour window took 38.739 ms
of database execution time after `ANALYZE`. The data used only two users and
two doors; this is a local query measurement, not an API stress test or an
end-to-end latency measurement.

Existing migrations include user/time and door/time indexes for events and
decisions. Whether further optimization is needed (SW-T44) requires
representative data, workload, repeated measurements, and query plans; this
single measurement does not establish that SW-T44 is complete.
