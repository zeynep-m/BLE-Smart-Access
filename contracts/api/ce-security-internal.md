# CE security service: internal API

Status: **CE internal API** (CE-T3, CE-T17, CE-T18); response fields follow `contracts/api/openapi.yaml`. Caller: the Node.js backend only. Decision record: [ADR-0001](../../docs/decisions/ADR-0001-ce-security-service-boundary.md).

The service (Python/FastAPI, `services/security`) is stateless and never connects to PostgreSQL. The backend reads the rows, sends them as context, and stores what comes back. Interactive docs: run the service and open `/docs`.

## Common rules

- Base URL: configured in the backend, e.g. `http://ce-security:8100` (internal network only, never exposed to the internet).
- Every `/internal/...` call carries `X-Internal-Token: <CE_INTERNAL_TOKEN>`; a missing or wrong token gets `401`.
- JSON in and out; UUIDs as lower-case strings; times ISO 8601 with offset (the service answers in UTC, `...Z`).
- Latency budget: the CE share of the 2000 ms end-to-end target is < 500 ms (CE-T24); a check takes well under 10 ms on a laptop.

## `GET /healthz`

No token. `{"status":"ok","service":"ce-security","credential_version":1,"credential_ttl_s":60,"key_id":"ce-door-key/v1","dev_mode":false}`

## `POST /internal/v1/access/check` — checkAccess()

Called by the backend inside its `POST /api/v1/access/credentials` handler (the app's request).

Request:

```json
{
  "request_id": "optional, echoed back",
  "user_id": "<from the verified JWT, never from the app's body>",
  "door_id": "<doors.door_id UUID resolved by the backend from the app's door bleId>",
  "device_challenge": "<22 chars base64url: the door's deviceChallenge>",
  "context": {
    "user": {"user_id": "...", "ble_id": 2, "account_status": "active", "revoked": false},
    "door": {"door_id": "...", "ble_id": 1, "door_status": "active", "device_id": "...", "device_status": "active", "policy_version": 12},
    "grants": [{"grant_id": "...", "door_id": "...", "access_role": "staff", "grant_status": "active",
                "valid_from": "2026-01-01T00:00:00Z", "valid_until": null,
                "schedule_rule": {"days": ["MON","TUE","WED","THU","FRI"], "startTime": "08:00", "endTime": "20:00", "timezone": "Europe/Istanbul"}}],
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
  "request_id": "...", "decision": "GRANTED", "reason_code": "OK", "evaluated_at": "...",
  "credential": {"credential_id": "<32 hex>", "door_id": "...", "issued_at": "...", "expires_at": "...", "blob": "<base64url, 80 bytes>"},
  "matched_grant_id": "...",
  "issuance": {"credential_id": "<uuid of the nonce>", "user_id": "...", "door_id": "...", "device_id": "...",
               "challenge_digest": "<hex sha256>", "issued_at": "...", "expires_at": "...",
               "policy_version": 12, "key_id": "ce-door-key/v1"}
}
```

DENIED: `{"decision":"DENIED","reason_code":"NO_PERMISSION","evaluated_at":"...","detail":"..."}` (reasons in [credentials](../credentials/README.md#policy-reasons-credential-request)).

Backend obligations on GRANTED, in one transaction: mark the user's expired `issued` rows `expired`; insert `issuance` into `credential_issuances` with `credential_status = 'issued'`; on a unique violation answer the app `OUTSTANDING_CREDENTIAL` instead. Then return to the app the contract's `CredentialGranted` / `CredentialDenied` (`decision`, `reasonCode`, `credential`). Record every decision (see `access_decisions` in the schema requests).

## `POST /internal/v1/revocation-lists/sign`

Request `{"door_ble_id": 1, "version": 12, "user_ble_ids": [2,7], "nonce": "<32 hex from the door's fetch>", "config": {"offlineMode":"enabled","rssiThreshold":-70}?, "request_tag": "<the door's X-CE-Tag on its GET>"}` → `{"door_ble_id","version","body","tag"}`. The service first checks `request_tag` (label `ce-revreq/v1`, see [offline-sync](../offline-sync/README.md)); a missing one is `422`, a wrong one `401 {"ok":false,"error":"BAD_REQUEST_TAG"}`, and nothing is signed. One call on purpose, so a list is never signed for an unverified request. The backend returns `body` byte-for-byte to the door with header `X-CE-Tag: <tag>`. `config` comes from `doors.offline_mode` and `doors.rssi_threshold`. `400` for a bad nonce, an id out of u32 range, or more than 256 users. Which users to send: see [offline-sync](../offline-sync/README.md).

## `POST /internal/v1/log-batches/verify`

Request `{"door_ble_id","device_id","body","tag","received_at"?}` where `body` is the exact bytes the door posted and `tag` its `X-CE-Tag` header.
`200 {"ok":true,"ack_up_to":41,"ack_tag":"<64 hex>","events":[<access_events rows>]}`. The backend answers the door with `ackUpTo` = `ack_up_to` and header `X-CE-Tag: <ack_tag>`, after the rows are stored (OQ-13, see [offline-sync](../offline-sync/README.md)) (row format in [events](../events/README.md)); `401 {"ok":false,"error":"BAD_TAG"}`; `400` for `BAD_BODY` / `BAD_RECORD`.

## `POST /internal/v1/doors/key`

Request `{"door_ble_id": 1}` → `{"door_ble_id","key_id","door_key":"<64 hex>"}`. Used once when a door is registered (`POST /doors` returns it to the installer as `doorKey`); the backend must show it once and never store it.

## Errors

`401` token, `422` body does not match the schema (FastAPI validation), `400` documented above, `500` bug: the backend must then answer the app with DENIED, never GRANTED.
