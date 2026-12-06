# CE analytics service: internal API

Status: **CE internal API** (CE-T15, CE-T19); output shapes follow `RiskScore` and the assistant response in `contracts/api/openapi.yaml`. Caller: the backend only. Advisory only: nothing here influences credential issuance or the door.

Python/FastAPI, `services/analytics-assistant`. Same rules as the [security service](ce-security-internal.md): internal network, `X-Internal-Token`, JSON.

## Reading events

The service reads `AccessLog` objects through `GET /api/v1/access-logs` (limit ≤ 200, follows `page.nextCursor`) with a bearer token from `POST /auth/service-token` (`clientId` `ce-assistant` by default, the score job uses `ce-risk`; secret from `CE_CLIENT_SECRET`, refreshed before the 5-minute expiry). Configuration: `CE_BACKEND_URL`, `CE_CLIENT_ID`, `CE_CLIENT_SECRET` (or a fixed `CE_BACKEND_TOKEN`). The backend may instead post `events` (AccessLog objects) in the request.

## `POST /internal/v1/risk/score`

Batch job: fits the Isolation Forest on the window and scores every event.

Request `{"events": [<AccessLog>], "contamination": 0.05}` (empty `events` = pull from the backend).

Response `{"events": 9876, "flagged": 412, "seconds": 0.41, "scores": [{"logId":"evt-0b7e4c2a-9d1f-5a3b-8c6e-2f4a1d9b7e30","score":0.73,"label":"suspicious","topFactors":["door rarely used by this user"],"scoredAt":"...Z","modelVersion":"iforest-3"}]}`. `score` is in [0, 1] on a scale fixed when the model is trained, so an event scores the same alone or in a large batch: 0 = the training median, 0.5 = the forest's flag threshold, 0.8 = rarer than 1 in 200 training events. `label` is `normal` (not flagged), `suspicious` (flagged, score ≥ 0.5) or `anomalous` (flagged, score ≥ 0.8). The backend applies no thresholds of its own (SW answer, 2026-11-22).

## Writing scores to the backend (ML task 16, SW-T33)

As agreed with Software Engineering: the CE service sends the scores; the backend does not call the endpoint above for them.

`python -m ce_analytics.score_job`, run on a schedule (every 15-60 minutes):

1. reads the last 30 days through `GET /api/v1/access-logs?from=...` (service token `ce-risk`, scope `logs:read`);
2. takes the events whose `AccessLog.id` it has not scored yet under the current `modelVersion` (it keeps the ids in `data/score_state.json`); reading a window, not "since the last run", also catches door records uploaded late;
3. trains on the window and scores the new events;
4. sends them to `POST /api/v1/risk/scores` (scope `risk:write`) as a JSON array of `RiskScore`, at most 200 per call.

The backend stores them in `risk_scores` (unique per `logId` and `modelVersion`), shows the latest as `AccessLog.riskScore`, rejects unknown `logId`s one by one while storing the rest, and pushes `risk-update` to the dashboard. Rejected ids are logged and not sent again. A new `modelVersion` scores the whole window again. `--dry-run --out scores.json` scores without sending.

The assistant reads these stored scores back: when it reads logs through `GET /api/v1/access-logs`, `AccessLog.riskScore` becomes the risk table behind `top_risky_events` (same 0–1 scale; ≥ 0.5 suspicious, ≥ 0.8 anomalous), so it never re-runs the model. Logs without a score are left out of that list.

## `POST /internal/v1/assistant/ask`

Request `{"question": "...", "conversationId": "..."?, "user": {"id": "...", "role": "admin" | "security"}, "events": [...]?}`. `user` is resolved by the backend from the dashboard user's JWT; any other role is 422.

Response `{"answer": "...", "conversationId": "...", "functionsUsed": ["denial_reasons"], "data": [{...}, ...], "grounded": true}`. `data` is always a list of flat rows (the dashboard renders it as a table, e.g. `busiest_doors` gives `[{"door_id": ..., "attempts": ...}]`); single-summary functions give one row, refusals give `[]`. Totals and other summary values are in `answer`. Only the permission-checked, read-only functions in `ce_analytics/assistant/functions.py` can run; personal data (`user_activity`) is admin-only; every number in the answer is checked against the function result (`grounded`). By default the router is the offline `KeywordRouter`; with `CE_ASSISTANT_ROUTER=gemini` and `GEMINI_API_KEY` the service uses the Gemini router (Google AI Studio function calling) behind the same interface, and returns 503 if Gemini is unavailable. The service keeps no conversation memory: `conversationId` is only echoed or generated (a standard UUID with dashes).
