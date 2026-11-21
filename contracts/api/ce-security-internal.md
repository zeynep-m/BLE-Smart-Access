# CE security service: internal API

Status: **proposed by CE** (CE-T3, CE-T17, CE-T18). Caller: the Node.js backend only. Decision record: [ADR-0001](../../docs/decisions/ADR-0001-ce-security-service-boundary.md).

The service (Python/FastAPI, `services/security`) is stateless and never connects to PostgreSQL. The backend reads the rows, sends them as context, and stores what comes back. Interactive docs: run the service and open `/docs`.

## Common rules

- Base URL: configured in the backend, e.g. `http://ce-security:8100` (internal network only, never exposed to the internet).
- Every `/internal/...` call carries `X-Internal-Token: <CE_INTERNAL_TOKEN>`; a missing or wrong token gets `401`.
- JSON in and out; UUIDs as lower-case strings; times ISO 8601 with offset (the service answers in UTC, `...Z`).
- Latency budget: the CE share of the 2000 ms end-to-end target is < 500 ms (CE-T24); a check takes well under 10 ms on a laptop.

## `GET /healthz`

No token. `{"status":"ok","service":"ce-security","credential_version":2,"credential_ttl_s":60,"key_id":"ce-door-key/v2","dev_mode":false}`

## `POST /internal/v1/access/check` — checkAccess()

Called by the backend inside its `POST /api/v1/access/credentials` handler (the app's request).

Request:

```json
{
  "request_id": "optional, echoed back",
  "user_id": "<from the verified JWT, never from the app's body>",
  "door_id": "<from the app's body: the door's BLE advertisement>",
  "challenge": "<32 hex chars from the advertisement>",
  "context": {
    "user": {"user_id": "...", "account_status": "active", "revoked": false},
    "door": {"door_id": "...", "door_status": "active", "device_id": "...", "device_status": "active", "policy_version": 12},
    "grants": [{"grant_id": "...", "door_id": "...", "access_role": "staff", "grant_status": "active",
                "valid_from": "2026-01-01T00:00:00Z", "valid_until": null,
                "schedule_rule": {"days": [1,2,3,4,5], "start": "08:00", "end": "20:00"}}],
    "outstanding_credential": {"credential_id": "...", "expires_at": "2026-10-07T07:01:00Z"}
  }
}
```

All four `context` keys are required (send `null` / `[]` where there is nothing), every field shown is required, and every time must carry an offset. A missing field or a time without offset is a `422`, never a silent default: the engine must not allow access because something was left out.

How the backend fills the context:

| Field | Query |
|---|---|
| `user` | `users` row of the JWT user, or `null` |
| `door` | `doors` row + its `door_devices` row (`device_id`, `device_status`, `policy_version`), or `null` |
| `grants` | all `access_grants` rows with this `user_id` and `door_id` (any status; the engine filters) |
| `outstanding_credential` | newest `credential_issuances` row of the user with `credential_status = 'issued'`, or `null` |

Response `200` (decision in the body, not the status code):

```json
{
  "request_id": "...", "decision": "ALLOW", "reason": "OK", "evaluated_at": "...",
  "credential": "<base64, 104 bytes>", "credential_id": "...", "expires_at": "...",
  "matched_grant_id": "...",
  "issuance": {"credential_id": "...", "user_id": "...", "door_id": "...", "device_id": "...",
               "challenge_digest": "<hex sha256>", "issued_at": "...", "expires_at": "...",
               "policy_version": 12, "key_id": "ce-door-key/v2"}
}
```

DENY: `{"decision":"DENY","reason":"NO_PERMISSION","evaluated_at":"...","detail":"..."}` (reasons in [credentials](../credentials/README.md#policy-reasons-credential-request)).

Backend obligations on ALLOW, in one transaction: mark the user's expired `issued` rows `expired`; insert `issuance` into `credential_issuances` with `credential_status = 'issued'`; on a unique violation answer the app `OUTSTANDING_CREDENTIAL` instead. Then return to the app only `decision`, `reason`, `credential`, `credential_id`, `expires_at` (HTTP 200 for ALLOW, 403 for DENY, 400 for `INVALID_REQUEST`). Record every decision (see `access_decisions` in the schema requests).

## `POST /internal/v1/revocation-lists/sign`

Request `{"door_id": "...", "version": 12, "user_ids": ["..."], "nonce": "<32 hex from the door's fetch>"}` → `{"door_id","version","body","tag"}`. The backend returns `body` byte-for-byte to the door with header `X-CE-Tag: <tag>`. `400` for a bad UUID or nonce, or more than 256 users. Which users to send: see [offline-sync](../offline-sync/README.md).

## `POST /internal/v1/log-batches/verify`

Request `{"door_id","device_id","body","tag","received_at"?}` where `body` is the exact bytes the door posted and `tag` its `X-CE-Tag` header.
`200 {"ok":true,"ack_up_to":41,"events":[<access_events rows>]}` (row format in [events](../events/README.md)); `401 {"ok":false,"error":"BAD_TAG"}`; `400` for `BAD_BODY` / `BAD_RECORD`.

## Errors

`401` token, `422` body does not match the schema (FastAPI validation), `400` documented above, `500` bug: the backend must then answer the app with a DENY, never an ALLOW.
