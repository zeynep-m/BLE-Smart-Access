# Analytics assistant (Computer Engineering)

Isolation Forest scoring and restricted query assistant. **Advisory only**: nothing here is consulted when a credential is issued or a door opens. Python 3.11+, scikit-learn, FastAPI. Internal service: only the backend calls it ([contract](../../contracts/api/ce-analytics-internal.md)).

| File | What it does | WBS |
|---|---|---|
| `ce_analytics/generate_logs.py` | synthetic access events with labelled anomalies (off-hours, unusual doors, denial bursts, rapid door hopping), UUIDs from the seed namespace | CE-T5, CE-T10 |
| `ce_analytics/features.py` | 13 label-free features per event | CE-T11 |
| `ce_analytics/model.py` | Isolation Forest: risk in [0, 1] and a flag per event | CE-T11, CE-T14 |
| `ce_analytics/evaluate.py` | detection rate, false positives, 10,000-record timing against Section 7.2 | CE-T14 |
| `ce_analytics/sources.py` | `access_events` rows → analytics frame; reads live events through the backend API | CE-T19 |
| `ce_analytics/assistant/` | permission-checked read-only functions, router, grounding check | CE-T15 |
| `ce_analytics/api.py` | `POST /internal/v1/risk/score`, `POST /internal/v1/assistant/ask` | CE-T15, CE-T19 |

## Setup, test, evaluate

```sh
cd services/analytics-assistant
pip install -r requirements.txt
python -m pytest                       # 8 tests
python -m ce_analytics.generate_logs   # writes data/access_logs.csv (git-ignored)
python -m ce_analytics.evaluate
CE_DEV_MODE=1 uvicorn ce_analytics.api:app --port 8200
```

Environment for a shared instance: `CE_INTERNAL_TOKEN`, and to pull events from the backend `CE_BACKEND_URL` and `CE_BACKEND_TOKEN`.

**Read the evaluation numbers carefully.** The synthetic anomalies are easy to separate, so the model passes the targets with room to spare (100 % detection, 3.5 % false positives). That says more about the generator than about the model. Next step: anomalies that resemble normal behaviour (a staff member at a plausible but unusual hour, a single replay instead of a burst).

The router in `assistant/assistant.py` is an offline keyword stand-in; the LLM router (Google AI Studio, CE-T15) plugs in behind the same `route()` interface. Identifiers in questions are UUIDs.
