# Analytics assistant (Computer Engineering)

Isolation Forest scoring and restricted query assistant. **Advisory only**: nothing here is consulted when a credential is issued or a door opens. Python 3.11+, scikit-learn, FastAPI. Internal service: only the backend calls it ([contract](../../contracts/api/ce-analytics-internal.md)).

| File | What it does | WBS |
|---|---|---|
| `ce_analytics/generate_logs.py` | synthetic access events with labelled anomalies (off-hours, unusual doors, denial bursts, rapid door hopping), contract-style ids | CE-T5, CE-T10 |
| `ce_analytics/features.py` | 13 label-free features per event | CE-T11 |
| `ce_analytics/model.py` | Isolation Forest: risk in [0, 1] and a flag per event | CE-T11, CE-T14 |
| `ce_analytics/evaluate.py` | detection rate, false positives, 10,000-record timing against Section 7.2 | CE-T14 |
| `ce_analytics/sources.py` | contract `AccessLog` objects → analytics frame; reads `GET /api/v1/access-logs` with service-token auth and cursor paging | CE-T19 |
| `ce_analytics/assistant/` | permission-checked read-only functions, router, grounding check | CE-T15 |
| `ce_analytics/api.py` | `POST /internal/v1/risk/score`, `POST /internal/v1/assistant/ask` | CE-T15, CE-T19 |

## Setup, test, evaluate

```sh
cd services/analytics-assistant
pip install -r requirements.txt
python -m pytest                       # 9 tests
python -m ce_analytics.generate_logs   # writes data/access_logs.csv (git-ignored)
python -m ce_analytics.evaluate
CE_DEV_MODE=1 uvicorn ce_analytics.api:app --port 8200
```

Environment for a shared instance: `CE_INTERNAL_TOKEN`, and to pull events from the backend `CE_BACKEND_URL` with `CE_CLIENT_ID` (`ce-risk`) and `CE_CLIENT_SECRET` (or a fixed `CE_BACKEND_TOKEN`).

**Read the evaluation numbers carefully.** Data is synthetic. With only obvious anomalies the model scored 100 % / 3.5 %; with subtle ones added (a single late entry, a single probe at someone else's door) it scores about 95 % detection and 6 % false positives on a small test set (about 20 anomalies). Real logs will behave differently.

The router in `assistant/assistant.py` is an offline keyword stand-in; the LLM router (Google AI Studio, CE-T15) plugs in behind the same `route()` interface. Identifiers in questions are UUIDs. Not done: the LLM router, per-role evaluation (needs a role definition in the schema), and writing scores back to the backend (no such route in the contract).
