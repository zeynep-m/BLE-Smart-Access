# Backend test scripts (SW-T43)

Manual scripts behind [docs/stress-test-results.md](../../../docs/stress-test-results.md). Node 18+, no npm
packages. Run them from `services/backend` with the backend, the CE security service (port 8100) and the
database running. (`stress.mjs` is not named `*-test.mjs` on purpose: `node --test` would pick it up as a
test file.) Use them only against a local or test setup, never a shared or deployed one.

- `stress.mjs`: logs in as an admin, creates a test door and `REQUESTS` test users with a permission,
  then measures requests/s and p50/p95/p99 for `GET /health`, `GET /users`, `POST /auth/login`,
  `POST /doors/{id}/logs` (signed batch) and `POST /access/credentials` at each concurrency in `LEVELS`.
  It waits 65 s between credential runs (one credential per user per 60 s) and disables the test users and
  door at the end. Needs `ADMIN_PASSWORD` (set it with `src/auth/set-password.js`).
- `uptime.mjs`: calls backend `/health` and CE `/healthz` every `INTERVAL_S` seconds for `HOURS` hours and
  reports availability, outages and p95. Ctrl+C stops early and still writes the summary.

```powershell
$env:ADMIN_PASSWORD="<local admin password>"
node scripts/stress.mjs
node scripts/uptime.mjs
```

Results are written next to the scripts (`stress-results-*.txt`, `uptime-*.csv/txt`) and are git-ignored.
