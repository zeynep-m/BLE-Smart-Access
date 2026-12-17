# CE latency profile (CE-T24)

Target (proposal, CE O6): the CE subsystem uses less than **500 ms** of the 2000 ms end-to-end unlock budget.

All values below were already measured for other tasks; this page collects them per CE step and compares them with the budget. Sources: [door measurements](ce-door-measurements.md), the credential-issuance and stress-test runs in the final report (Sections 5.2–5.3, Table 8).

## CE steps on the unlock path

An unlock passes through CE twice: once in the CE security service when the phone asks the backend for a credential, and once on the door when `ce_verify()` checks it.

| Step | Where | Measurement | Result |
|---|---|---|---|
| Policy check + credential signing (`POST /internal/v1/access/check`) | CE security service | 500 sequential requests, local HTTP, one development machine | median 1.9 ms, p95 2.7 ms, max 7.1 ms |
| Whole backend credential request, incl. the CE call (`POST /access/credentials`) | backend + CE + PostgreSQL | 500 sequential requests, no JWT / rate limit | mean 6.2 ms, median 5.8 ms, p95 8.4 ms, worst 28 ms |
| Same endpoint under load | backend + CE + PostgreSQL, team laptop, real JWT and rate limiting | 1 / 10 / 50 concurrent clients, 200 requests per step | p99 14.5 / 89.6 / 191.0 ms |
| `ce_verify()` (HMAC-SHA256 and all door checks) | ESP32-C3 at 160 MHz | `esp_timer` around the call, 20 unlocks | mean 0.32 ms (322–331 µs) |

**CE share of one unlock:** about 2.7 ms (p95 of the service) + 0.33 ms (door) ≈ **3 ms**, under 1 % of the 500 ms budget. Even the worst measured case, the whole credential endpoint at 50 concurrent clients (p99 191 ms, which also includes the backend and the database), stays under the CE budget on its own.

A live run with real JWT and the full scenario (CE-T23) measured a 12.5 ms median for the same credential endpoint, see [ce-t23-live-run](ce-t23-live-run.md); the difference comes from the setup, not from a regression.

## CE work outside the unlock path

These steps do not delay an unlock, so they are not counted against the 500 ms budget.

| Step | Measurement | Result |
|---|---|---|
| Signed log batch upload (`POST /doors/{id}/logs`, backend + CE verification) | stress test, 1 / 10 / 50 clients | p95 8.0 / 52.1 / 136.2 ms |
| Risk scoring (feature preparation + Isolation Forest) | 10,000 records | 0.4–0.6 s per batch (target < 30 s) |
| CE service health check (`/healthz`) | polled every 5 s for 28.9 min | p95 12.6 ms, 347 of 347 successful |

## Limits

- Service timings are from one development machine or the team laptop, not a production server.
- The door value is from the ESP32-C3 in the bench set-up (test build), not the installed door.
- The phone's BLE scan and connection are not CE steps and are not included here; the end-to-end target is tracked under SE O4 / SW-T42.
- The query assistant is not on the unlock path; its response time depends on the Gemini API and was not measured.

## Result

✅ CE latency < 500 ms: about 3 ms per unlock in normal operation; under 200 ms for the whole credential request even at 50 concurrent clients.
