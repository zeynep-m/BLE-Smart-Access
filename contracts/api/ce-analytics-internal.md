# CE analytics service: internal API

Status: **proposed by CE** (CE-T15, CE-T19). Caller: the backend only (SW-T33 risk-score endpoint, dashboard assistant). Advisory only: nothing here influences credential issuance or the door.

Python/FastAPI, `services/analytics-assistant`. Same rules as the [security service](ce-security-internal.md): internal network, `X-Internal-Token`, JSON.

## `POST /internal/v1/risk/score`

Batch job: fits the Isolation Forest on the given window and scores every event.

Request `{"events": [<access_events rows>], "contamination": 0.05}`. With `events` empty the service pulls from the backend (`CE_BACKEND_URL`, `CE_BACKEND_TOKEN`), as Section 3.2 requires ("consumes access-event data through the backend REST API").

Response `{"events": 9876, "flagged": 412, "seconds": 0.41, "scores": [{"event_id": "...", "risk": 0.73, "flagged": true}]}`. `risk` is in [0, 1], higher is more unusual. The backend stores or forwards it to the dashboard; targets: 10,000 records in < 30 s, detection ≥ 85 %, false positives ≤ 10 %.

## `POST /internal/v1/assistant/ask`

Request `{"question": "Why were people denied this week?", "role": "admin" | "security", "events": [...]?}`. `role` is resolved by the backend from the dashboard user's JWT, never typed by the user.

Response `{"answer": "...", "function": "denial_reasons", "arguments": {"hours": 168}, "result": {...}, "grounded": true}`. The assistant can only run the permission-checked, read-only functions in `ce_analytics/assistant/functions.py`; personal data (`user_activity`) is admin-only; every number in the answer is checked against the function result (`grounded`). The current router is an offline keyword stand-in; the LLM router (Google AI Studio, CE-T15) plugs in behind the same interface.
