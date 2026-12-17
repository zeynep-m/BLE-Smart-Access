# Running score_job against the real backend (CE-T19, ML task 16)

`score_job` reads `GET /api/v1/access-logs` with the `ce-risk` service token, scores the events with the Isolation Forest and writes them to `POST /api/v1/risk/scores`. This page shows how to run it against the merged backend on one machine, and what the first run gave. The automated version of the same chain is `services/backend/src/risk/power-cut.e2e.ce.test.js` (backend CI).

## Steps (development data only)

From the repository root, with PostgreSQL 16 on localhost and Node 22:

```sh
# 1. Database with every backend migration
createdb -h localhost -U postgres ble_staging
for f in $(ls services/backend/migrations/*.sql | sort); do
  psql -h localhost -U postgres -d ble_staging -v ON_ERROR_STOP=1 -f "$f"; done

# 2. Three weeks of synthetic door events (95 users, 6 doors, labelled anomalies)
cd services/analytics-assistant
mkdir -p data      # data/ is gitignored, so the seed files are never committed
python scripts/seed_backend_db.py --out data/seed.sql --labels data/labels.csv
psql -h localhost -U postgres -d ble_staging -v ON_ERROR_STOP=1 -f data/seed.sql

# 3. CE security service (development keys) and the backend
(cd ../security && CE_DEV_MODE=1 python -m uvicorn ce_security.api.app:app --port 8100 &)
cd ../backend && npm ci
export POSTGRES_HOST=localhost POSTGRES_DB=ble_staging POSTGRES_USER=postgres POSTGRES_PASSWORD=postgres
export CE_SECURITY_URL=http://localhost:8100 CE_INTERNAL_TOKEN=dev-internal-token
node src/auth/set-service-secret.js ce-risk     # prints the secret once
node src/server.js &

# 4. score_job: a dry run first, then the real run
cd ../analytics-assistant
export CE_BACKEND_URL=http://localhost:3000 CE_CLIENT_SECRET=<secret from step 3>
rm -f data/score_state.json   # after a reseed; otherwise score_job reports "0 new" (or set CE_SCORE_STATE)
python -m ce_analytics.score_job --dry-run
python -m ce_analytics.score_job
```

`CE_ALARM_SHARE` (default 0.05) and `CE_DOOR_ALARM_SHARE` (JSON, door id -> share, e.g. 0.08 for a sensitive door) set the alarm budget; see `score_job.py`.

## First run (6 December 2026, main after #81)

| Step | Result |
|---|---|
| Seed | 4,187 events, 95 users, 6 doors, 99 labelled anomalies |
| `--dry-run` | 4,187 events scored in 1.5–2 s, nothing sent |
| Real run | 4,187 scores stored, 0 rejected, 210 flagged, model `iforest-3`, written by client `ce-risk` |
| Second run | 0 new events, nothing sent |
| Read back (`GET /access-logs`, `riskScore`) | about 98–99 of 99 labelled anomalies flagged, about 2.7–2.8 % of normal events flagged (the seed is shifted to "now", so the hours move between runs; a second run on a clean machine gave 99 of 99 and 2.7 %) |

The read-back figures are in-sample (the model learns from the same three weeks it scores) and the data is synthetic, so they show that the chain works end to end, not a detection rate; the held-out results in [ce-ml-sensitivity.md](ce-ml-sensitivity.md) remain the reference. At the same point all 220 backend tests (PostgreSQL 16, real CE service, DoorSimulator, real score_job) passed.

To compare stored scores with the labels:

```python
import pandas as pd
from ce_analytics.sources import RestSource
src = RestSource("http://localhost:3000", client_id="ce-risk", client_secret="<secret>", hours=24 * 30)
src.records()
m = pd.read_csv("data/labels.csv").merge(src.risk, left_on="logId", right_on="event_id")
print(m.groupby("label").flagged.mean())
```

## Still open

- The production `ce-risk` secret: SW decision. (`score_job` now runs every 15 min as the `score-job` service in `docker-compose.yml`, PR #90.)
- Labelled logs from a live backend run (ML task 17, CE-T23): [results](ce-t23-live-run.md). Logs from real users and the real door are still open.
