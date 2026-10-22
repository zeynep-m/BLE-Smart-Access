# Backend API

Planned Node.js service with PostgreSQL persistence and the only public application API. It owns user, door, permission, session, access-event, and dashboard APIs, and orchestrates access requests to the private CE policy service.

The backend validates the app session, forwards the door challenge and request context to CE, and returns the CE decision/ticket to the app. Keep allow/deny rules and ticket issuance in one authoritative CE policy boundary; do not duplicate them in route handlers. The backend is the only component that should access the application database directly.

## Local database

From the repository root, copy `.env.example` to `.env`, then run:

```sh
cp .env.example .env
docker compose up -d db
```

This starts local PostgreSQL 18 on `localhost:5432`. The credentials in `.env.example` are for throwaway local development only. Do not use them for a shared or deployed database, and do not commit `.env`.

The initial migration is [0001_initial_schema.sql](migrations/0001_initial_schema.sql). Execute it against local development data only if you are not using the Compose initialization mount. Verify the result with:

```sql
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
ORDER BY table_name;
```

The SW-T3 schema has been approved by Software Engineering, Computer Engineering, and Electrical and Electronics Engineering for the project prototype. Open decisions that affect later contracts remain documented in `docs/architecture/data-model.md`. To stop the local database, run `docker compose down`; to erase local data and start fresh, run `docker compose down -v`.
