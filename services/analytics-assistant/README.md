# Analytics assistant (Computer Engineering)

Isolation Forest scoring and restricted query assistant. **Advisory only**: nothing here is consulted when a credential is issued or a door opens. Python 3.11+, scikit-learn, FastAPI. Internal service: only the backend calls it ([contract](../../contracts/api/ce-analytics-internal.md)).

| File | What it does | WBS |
|---|---|---|
| `ce_analytics/generate_logs.py` | synthetic access events with labelled anomalies (off-hours, unusual doors, denial bursts, rapid door hopping) and slow multi-day campaigns ([scenarios](../../docs/architecture/ce-slow-attack-scenarios.md)), contract-style ids, no user id where the door has none | CE-T5, CE-T10, ML task 18 |
| `ce_analytics/features.py` | 20 label-free features per event; user-less door events grouped by door; habits from the training window; multi-day repetition | CE-T11, ML task 18 |
| `ce_analytics/model.py` | Isolation Forest: a flag per event and risk in [0, 1] on a scale fixed at training time (0.5 = flagged) | CE-T11, CE-T14, ML task 16 |
| `ce_analytics/evaluate.py` | detection rate, false positives, 10,000-record timing against Section 7.2; detection of slow campaigns per kind | CE-T14, ML task 18 |
| `ce_analytics/sources.py` | contract `AccessLog` objects → analytics frame; reads `GET /api/v1/access-logs` with service-token auth and cursor paging | CE-T19 |
| `ce_analytics/score_job.py` | scheduled job: new access logs → scores → `POST /api/v1/risk/scores` ([contract](../../contracts/api/ce-analytics-internal.md)) | ML task 16, SW-T33 |
| `ce_analytics/sensitivity.py` | alarm budget, days to notice, training period, no RSSI, ablation, compared at equal false-positive rates ([results](../../docs/architecture/ce-ml-sensitivity.md)) | ML task 18 |
| `ce_analytics/real_logs.py` | data check and evaluation of an `AccessLog` export (JSON or CSV, optional `label`/`scenario`) | ML task 17 |
| `ce_analytics/assistant/` | permission-checked read-only functions, router, grounding check | CE-T15 |
| `ce_analytics/api.py` | `POST /internal/v1/risk/score`, `POST /internal/v1/assistant/ask` | CE-T15, CE-T19 |

## Setup, test, evaluate

```sh
cd services/analytics-assistant
pip install -r requirements.txt
python -m pytest                       # 33 tests
python -m ce_analytics.generate_logs   # writes data/access_logs.csv (git-ignored)
python -m ce_analytics.evaluate
python -m ce_analytics.real_logs export.json      # check + evaluate an AccessLog export
python -m ce_analytics.score_job --dry-run --out scores.json   # needs CE_BACKEND_URL
CE_DEV_MODE=1 uvicorn ce_analytics.api:app --port 8200
```

Environment for a shared instance: `CE_INTERNAL_TOKEN`, and to pull events from the backend `CE_BACKEND_URL` with `CE_CLIENT_ID` (`ce-assistant` for the assistant, the default; `ce-risk` for the scoring job) and `CE_CLIENT_SECRET` (or a fixed `CE_BACKEND_TOKEN`). The scoring job uses the same backend settings and keeps its state in `data/score_state.json` (git-ignored; `CE_SCORE_STATE` to move it).

**Read the evaluation numbers carefully.** Data is synthetic. Part 1 (report targets, about 20 anomalies, a small test set): about 90 % detection and 5 % false positives. Part 2 (slow and stealthy campaigns, 100 campaigns on ten held-out seeds): 81 % of campaigns noticed at 3.3 % false positives; account sharing and time drift are the hardest (50 % and 60 %). Details and the before/after table: [ce-slow-attack-scenarios](../../docs/architecture/ce-slow-attack-scenarios.md). Real logs will behave differently.

Routers: with `CE_ASSISTANT_ROUTER=gemini` and `GEMINI_API_KEY` the assistant uses `GeminiRouter` (Google AI Studio function calling, CE-T14), which can reach every question type. Without them it falls back to the offline `KeywordRouter` in `assistant/assistant.py`, which only routes risk / suspicious, why / reason, how-many and user-UUID questions; anything else (e.g. "Which doors are busiest?") gets the help text listing the available questions. Identifiers in questions are UUIDs. Not done: per-role evaluation (needs a role definition in the schema). Writing scores back to the backend is implemented in `score_job.py` and waits for the backend route (SW-T33).
