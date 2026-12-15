# Backend test and stress test results (SW-T43)

Measured on 2026-12-06 by Yiğit. These results come from a test setup, not from a production server.

## Automated backend tests

All 220 backend tests passed (0 failed, 0 skipped, about 9 s), run with `npm test` in `services/backend`
with every test service available: PostgreSQL 18 (docker compose, migrations and seed), the CE security
service (`CE_DEV_MODE=1`), the CE analytics Python environment and the CE DoorSimulator.

| Kind | Tests | Needs |
|---|---|---|
| Unit | 105 | nothing external (in-memory store or fake database) |
| Integration, PostgreSQL | 96 | `TEST_DATABASE_URL` |
| Integration, PostgreSQL + real CE service | 14 | `CE_TEST_URL` or the CE assistant |
| End-to-end with the DoorSimulator | 5 | database, CE service and the Python DoorSimulator (+ `score_job`) |
| **Total** | **220** | |

Without the environment variables, only the 105 unit tests run and the rest are skipped without an error.
The number of tests has grown since this run; CI runs the full suite on every backend change.

## API stress test

**Setup:** a Windows laptop with the backend (Node.js), the CE security service (development mode) and
PostgreSQL 18 (Docker) on the same machine, the setup used for the door tests. Real JWT verification and
rate limits were on. Each row is 200 requests; the login and credential rows used 200 different test users.
The test waited 65 s between credential steps, because a user can hold only one credential per 60 s
(OQ-1).

**Script:** [`services/backend/scripts/stress.mjs`](../services/backend/scripts/stress.mjs); how to run it:
[scripts README](../services/backend/scripts/README.md).

**Result:** 3,000 requests to five endpoints at 1, 10 and 50 concurrent clients, all successful (0 %
errors). The same test in a cloud test environment also had 0 % errors, with similar numbers.

| Endpoint | Concurrent | Requests/s | p50 (ms) | p95 (ms) | p99 (ms) | Errors |
|---|---|---|---|---|---|---|
| `GET /health` | 1 | 3915 | 0.2 | 0.4 | 0.7 | 0 % |
| `GET /health` | 10 | 5354 | 1.5 | 4.0 | 5.1 | 0 % |
| `GET /health` | 50 | 3202 | 14.4 | 23.8 | 24.4 | 0 % |
| `GET /users` (admin, 50 records) | 1 | 344 | 2.8 | 3.5 | 4.9 | 0 % |
| `GET /users` | 10 | 1165 | 8.2 | 10.5 | 11.4 | 0 % |
| `GET /users` | 50 | 1151 | 42.9 | 49.9 | 50.4 | 0 % |
| `POST /auth/login` | 1 | 19 | 51.9 | 73.7 | 84.8 | 0 % |
| `POST /auth/login` | 10 | 84 | 114.9 | 143.9 | 155.2 | 0 % |
| `POST /auth/login` | 50 | 78 | 625.7 | 664.0 | 671.2 | 0 % |
| `POST /doors/{id}/logs` (signed batch) | 1 | 150 | 6.4 | 8.0 | 11.1 | 0 % |
| `POST /doors/{id}/logs` | 10 | 441 | 18.9 | 52.1 | 64.8 | 0 % |
| `POST /doors/{id}/logs` | 50 | 449 | 99.2 | 136.2 | 164.3 | 0 % |
| `POST /access/credentials` | 1 | 90 | 11.0 | 12.2 | 14.5 | 0 % |
| `POST /access/credentials` | 10 | 385 | 22.3 | 68.7 | 89.6 | 0 % |
| `POST /access/credentials` | 50 | 393 | 116.9 | 178.5 | 191.0 | 0 % |

- **Login is the slowest** because passwords are checked with scrypt, which is slow on purpose. On this
  laptop it levels off at about 80 logins per second.
- **Credential issuance**, the step that matters for opening a door, stays at p99 191 ms with 50 concurrent
  clients, well inside the 2000 ms end-to-end budget.
- **Door log upload:** 600 signed log batches were stored without an error.

## Credential request time

`POST /api/v1/access/credentials`, granted requests only. Each request checks the grant in PostgreSQL, calls
the CE service for the policy decision and the HMAC signature, and writes `credential_issuances` and
`access_decisions`.

- 500 requests, one at a time, each by a different user, repeated twice.
- Average 6.2 ms, median 5.8 ms, p95 8.4 ms, p99 11–12 ms, worst 28 ms, no errors.
- Setup: a Linux cloud test machine with the backend, CE service and PostgreSQL 18 on one host, CE in
  development mode. JWT verification and rate limits were not part of this measurement (same setup as
  `credentials.ce.test.js`).

This is only the server's share of the 2000 ms end-to-end target; BLE and network time are not included.

## Health monitoring

On 2026-12-06 [`services/backend/scripts/uptime.mjs`](../services/backend/scripts/uptime.mjs) checked the backend `/health`
and the CE service `/healthz` every 5 s:

- Laptop: 28.9 minutes, 347 of 347 checks ok per service (100 %), no outage; p95 response time 7.9 ms
  (backend) and 12.6 ms (CE).
- Cloud test environment: 15 minutes, 180 of 180 checks ok (100 %), no outage; p95 2.4 ms.

On 2026-12-08 the team checked `/health` again every 5 minutes for 2 hours (24 checks); every check returned ok.

The backend `/health` shows that the server is running; it does not check the database.

## Limits

- Backend, CE service and database ran on one machine, so there is no network latency between them.
- The stress test and health monitor scripts are in [`services/backend/scripts/`](../services/backend/scripts/README.md);
  run them only against a local or test setup. The script behind the credential request timing is not in this
  repository.
- These are short test runs on development setups, not measurements of a deployed system.
