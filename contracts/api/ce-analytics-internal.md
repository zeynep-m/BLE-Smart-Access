# CE analytics service: internal API

Status: **CE internal API** (CE-T15, CE-T19); output shapes follow `RiskScore` and the assistant response in `contracts/api/openapi.yaml`. Caller: the backend only. Advisory only: nothing here influences credential issuance or the door.

Python/FastAPI, `services/analytics-assistant`. Same rules as the [security service](ce-security-internal.md): internal network, `X-Internal-Token`, JSON.

## Reading events

The service reads `AccessLog` objects through `GET /api/v1/access-logs` (limit ≤ 200, follows `page.nextCursor`) with a bearer token from `POST /auth/service-token` (`clientId` `ce-risk` or `ce-assistant`, secret from `CE_CLIENT_SECRET`, refreshed before the 5-minute expiry). Configuration: `CE_BACKEND_URL`, `CE_CLIENT_ID`, `CE_CLIENT_SECRET` (or a fixed `CE_BACKEND_TOKEN`). The backend may instead post `events` (AccessLog objects) in the request.

## `POST /internal/v1/risk/score`

Batch job: fits the Isolation Forest on the window and scores every event.

Request `{"events": [<AccessLog>], "contamination": 0.05}` (empty `events` = pull from the backend).

Response `{"events": 9876, "flagged": 412, "seconds": 0.41, "scores": [{"logId":"dec-17","score":0.73,"label":"suspicious","topFactors":["door rarely used by this user"],"scoredAt":"...Z","modelVersion":"iforest-1"}]}`. `score` is in [0, 1]; `label` is `normal` (< 0.5), `suspicious` (≥ 0.5), `anomalous` (≥ 0.8). The contract has no route for the service to write scores back: **proposal** in [ce-contract-proposals](../../docs/architecture/ce-contract-proposals.md); until then the backend stores what this endpoint returns.

## `POST /internal/v1/assistant/ask`

Request `{"question": "...", "conversationId": "..."?, "role": "admin" | "security", "events": [...]?}`. `role` is resolved by the backend from the dashboard user's JWT.

Response `{"answer": "...", "conversationId": "...", "functionsUsed": ["denial_reasons"], "data": {...}, "grounded": true}`. Only the permission-checked, read-only functions in `ce_analytics/assistant/functions.py` can run; personal data (`user_activity`) is admin-only; every number in the answer is checked against the function result (`grounded`). The router is an offline keyword stand-in; the LLM router (Google AI Studio) plugs in behind the same interface and is **not implemented yet**. The service keeps no conversation memory: `conversationId` is only echoed or generated.
