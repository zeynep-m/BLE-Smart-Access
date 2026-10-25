# Backend API

Planned Node.js service with PostgreSQL persistence and the only public application API. It owns user, door, permission, session, access-event, and dashboard APIs, and orchestrates access requests to the private CE policy service.

The backend validates the app session, forwards the door challenge and request context to CE, and returns the CE decision/ticket to the app. Keep allow/deny rules and ticket issuance in one authoritative CE policy boundary; do not duplicate them in route handlers. The backend is the only component that should access the application database directly.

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

## Local database

From the repository root, copy `.env.example` to `.env`, then run:

```sh
cp .env.example .env
docker compose up -d db
```

This starts local PostgreSQL 18 on `localhost:5432`. The credentials in `.env.example` are for throwaway local development only. Do not use them for a shared or deployed database, and do not commit `.env`.

The migrations are [0001_initial_schema.sql](migrations/0001_initial_schema.sql), [0002_notifications.sql](migrations/0002_notifications.sql), and [0003_ble_ids_and_active_device.sql](migrations/0003_ble_ids_and_active_device.sql). The third migration is the SW-T3 follow-up required by the SW-T4 contract: it assigns immutable BLE IDs to users and doors and permits at most one active device per door. Execute them against local development data only if you are not using the Compose initialization mount. Verify the result with:

```sql
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
ORDER BY table_name;
```

The SW-T9 notification migration adds storage for recipient-scoped, read-state notifications. API routes and payloads remain governed by the SW-T4 contract. To stop the local database, run `docker compose down`; to erase local data and start fresh, run `docker compose down -v`.
