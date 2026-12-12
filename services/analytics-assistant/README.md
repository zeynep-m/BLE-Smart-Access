# Analytics assistant (Computer Engineering)

Isolation Forest scoring and restricted query assistant. **Advisory only**: nothing here is consulted when a credential is issued or a door opens. Python 3.11+, scikit-learn, FastAPI. Internal service: only the backend calls it ([contract](../../contracts/api/ce-analytics-internal.md)).

| File | What it does | WBS |
|---|---|---|
| `ce_analytics/generate_logs.py` | synthetic access events with labelled anomalies (off-hours, unusual doors, denial bursts, rapid door hopping) and slow multi-day campaigns ([scenarios](../../docs/architecture/ce-slow-attack-scenarios.md)), contract-style ids, no user id where the door has none | CE-T5, CE-T10, ML task 18 |
| `ce_analytics/features.py` | 20 label-free features per event; user-less door events grouped by door; habits from the training window; multi-day repetition | CE-T11, ML task 18 |
| `ce_analytics/model.py` | Isolation Forest: a flag per event and risk in [0, 1] on a scale fixed at training time (0.5 = flagged) | CE-T11, CE-T14, ML task 16 |
| `ce_analytics/evaluate.py` | detection rate, false positives, 10,000-record timing against Section 7.2; detection of slow campaigns per kind | CE-T14, ML task 18 |
| `ce_analytics/sources.py` | contract `AccessLog` objects → analytics frame; reads `GET /api/v1/access-logs` with service-token auth and cursor paging | CE-T19 |
| `ce_analytics/score_job.py` | scheduled job: new access logs → scores → `POST /api/v1/risk/scores` ([contract](../../contracts/api/ce-analytics-internal.md)) | ML task 16, CE-T19 (uses SW-T33) |
| `ce_analytics/sensitivity.py` | alarm budget, days to notice, training period, no RSSI, ablation, compared at equal false-positive rates ([results](../../docs/architecture/ce-ml-sensitivity.md)) | ML task 18 |
| `ce_analytics/real_logs.py` | data check and evaluation of an `AccessLog` export (JSON or CSV, optional `label`/`scenario`) | ML task 17 |
| `ce_analytics/assistant/` | permission-checked read-only functions (12 question types), keyword router, Gemini router, grounding check | CE-T14, CE-T15, CE-T19 |
| `ce_analytics/api.py` | `POST /internal/v1/risk/score`, `POST /internal/v1/assistant/ask` | CE-T14, CE-T15, CE-T19 |
| `scripts/` | live checks against the real Gemini API or the local test database; not part of pytest ([README](scripts/README.md)) | CE-T15, CE-T19 |

## Setup, test, evaluate

```sh
cd services/analytics-assistant
pip install -r requirements.txt
python -m pytest                       # 95 tests, offline (never calls Gemini)
python -m ce_analytics.generate_logs   # writes data/access_logs.csv (git-ignored)
python -m ce_analytics.evaluate
python -m ce_analytics.real_logs export.json      # check + evaluate an AccessLog export
python -m ce_analytics.score_job --dry-run --out scores.json   # needs CE_BACKEND_URL
CE_DEV_MODE=1 uvicorn ce_analytics.api:app --port 8200
```

Environment for a shared instance: `CE_INTERNAL_TOKEN`, and to pull events from the backend `CE_BACKEND_URL` with `CE_CLIENT_ID` (`ce-assistant` for the assistant, the default; `ce-risk` for the scoring job) and `CE_CLIENT_SECRET` (or a fixed `CE_BACKEND_TOKEN`). The scoring job uses the same backend settings and keeps its state in `data/score_state.json` (git-ignored; `CE_SCORE_STATE` to move it).

**Read the evaluation numbers carefully.** Data is synthetic. Part 1 (report targets, about 20 anomalies, a small test set): about 90 % detection and 5 % false positives. Part 2 (slow and stealthy campaigns, 100 campaigns on ten held-out seeds): 81 % of campaigns noticed at 3.3 % false positives; account sharing and time drift are the hardest (50 % and 60 %). Details and the before/after table: [ce-slow-attack-scenarios](../../docs/architecture/ce-slow-attack-scenarios.md). Real logs will behave differently.

## Assistant

For a local Docker setup, enable the optional `assistant` Compose profile. The
service listens on `127.0.0.1:8200` and uses the offline keyword router; it does
not send questions or logs to an external model.

1. Start the backend and database. Create a `ce-assistant` service secret using
   the backend's `src/auth/set-service-secret.js` utility with the database's
   `POSTGRES_*` environment configured. It prints the secret once; replacing an
   existing secret invalidates that client's earlier tokens.
2. The backend uses the same `CE_INTERNAL_TOKEN` for both the assistant and
   the security service. If a security service is already configured, use its
   existing private token; otherwise generate a random token distinct from the
   service secret. Store the token as `CE_INTERNAL_TOKEN` and the service secret
   as `CE_ASSISTANT_CLIENT_SECRET` in a private local environment file outside
   the repository. Restrict its permissions to the owner and never commit or
   share the file.
3. From the repository root, run
   `docker compose --env-file /path/to/private-assistant.env --profile assistant up -d --build assistant`.
   The backend must also be restarted with
   `CE_ASSISTANT_URL=http://127.0.0.1:8200` and the same `CE_INTERNAL_TOKEN`,
   alongside its existing database configuration.

If you change an existing internal token, update and restart the security
service with that same token as well as the backend and assistant. Preserve the
security service's existing `CE_MASTER_KEY` and other key configuration; do
not generate a new master key as part of token rotation. Security operations
may be unavailable until all services use the same token. See the
[security service setup](../security/README.md) for its configuration.

The Compose profile reaches the host backend at
`http://host.docker.internal:3000` by default; `CE_BACKEND_URL` overrides this
if the backend is elsewhere. The service client has `logs:read` only. For
shared or deployed environments, configure appropriate private networking,
credentials and service lifecycle management instead of relying on this local
setup.

`POST /internal/v1/assistant/ask` answers a question by running one of the permission-checked, read-only functions in `ce_analytics/assistant/functions.py` (CE-T19). The backend proxy sends the caller as `user: {id, role}` (`role` is `admin` or `security`, anything else is 422), and `data` in the response is always a list of rows, so the dashboard can render it as a table; totals stay in `answer`.

- for `admin` and `security`: `count_events`, `denial_reasons`, `top_risky_events`, `busiest_doors`, `busiest_hours`, `door_denial_rates`, `daily_access_trends`, `after_hours_access`
- admin only (personal data): `user_activity`, `user_access_summary`, `repeated_denials`, `suspicious_access_patterns`

Every number in the answer is checked against the function result (`grounded`). `after_hours_access` converts UTC log times to Europe/Istanbul before comparing with working hours (09:00-18:00 local by default); `busiest_hours` reports `hour_utc`.

Routers: with `CE_ASSISTANT_ROUTER=gemini` and `GEMINI_API_KEY` the assistant uses `GeminiRouter` (Google AI Studio function calling, CE-T14; model from `GEMINI_MODEL`, default `gemini-3.1-flash-lite`), which can reach every question type. If Gemini is unreachable or times out, the endpoint returns 503 without exposing the error text. Without those settings it falls back to the offline `KeywordRouter` in `assistant/assistant.py`, which only routes risk / suspicious, why / reason, how-many and user-UUID questions; anything else (e.g. "Which doors are busiest?") gets the help text listing the available questions.

Prompt injection and hallucination (CE-T15): Gemini can only call functions allowed for the role; unknown function names, unknown parameters, wrong types, more than one call and out-of-range values are rejected, and API errors or timeouts are reported as unavailable, never as a refusal. Offline tests: `tests/test_task15_security.py`, `tests/test_task15_gemini_offline.py` (mocked Gemini), `tests/test_question_types.py`. Live checks: `scripts/test_task15_gemini_security.py`, `scripts/test_task19_gemini.py`.

Identifiers in questions are UUIDs. Not done: per-role evaluation (needs a role definition in the schema).
