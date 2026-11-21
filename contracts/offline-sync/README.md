# Offline synchronization contract

Status: **proposed by CE** (CE-T4, CE-T13). Needs review from SW (backend endpoints) and EEE (firmware, flash) and the advisor sign-off of AD-T1.
Decision record: [ADR-0003](../../docs/decisions/ADR-0003-hybrid-offline-policy.md).

## The hybrid policy, as implemented

| Report requirement (AD-T1) | How it is met |
|---|---|
| Online verification is the default | Every credential is issued online by the CE policy engine at request time; nothing is pre-issued. |
| Signed, time-limited offline authorization | The credential itself is the signed, time-limited authorization: the door verifies it locally (signature, door id, rotating challenge ≤ 60 s, RSSI, local revocation list) without contacting the backend. |
| Mandatory review of anything approved offline | A door whose last successful sync is older than `max_sync_age` (default 10 min) or that has not synced since boot is **offline**. Every event it records then carries `offline: true`, which becomes `access_events.offline_review_required = true`. |
| Offline mode can be turned off per door | Door setting `offline_mode`: `allow` (default) verifies and flags; `deny` refuses with `OFFLINE_NOT_ALLOWED` while offline. Stored per device (see schema requests) and provisioned to the door. |

Bounded exposure: a revoked user can open a door only with a credential issued before the revocation, only within its 60 s, and only at a door that has not synced since. In `deny` mode the exposure is additionally capped at `max_sync_age`.

## Door → backend endpoints (implemented by SW, signed and verified by CE)

The door never talks to the CE service. The backend exposes two routes for the door and asks the CE security service to sign or verify (see [ce-security-internal](../api/ce-security-internal.md)).

### Revocation list (door pulls)

`GET /api/v1/doors/{door_id}/revocations?nonce=<32 hex>` (route name is SW's choice). The door generates a fresh random nonce for every fetch.

Response body, exact bytes as signed:

```json
{"type":"revocation-list","door_id":"<uuid>","version":12,"nonce":"<the door's nonce>","user_ids":["<uuid>", "..."]}
```

Header `X-CE-Tag: <hex HMAC>` with label `ce-revlist/v2`. The backend gets body and tag from `POST /internal/v1/revocation-lists/sign`, passing the door's nonce through.

Door rules: verify the tag before parsing; reject another door's list; reject a list whose `nonce` is not the one it just sent (a captured old list cannot be replayed to make an offline door look synced); reject a version lower than the one held (rollback); at most 256 users; persist the list to flash before using it (survives power cuts). Only an accepted list resets the door's offline clock. If the stored list exists but cannot be read at boot, the door refuses every credential (`OFFLINE_NOT_ALLOWED`) until its next successful sync, so a corrupted file can never un-revoke anyone.

Which users the backend puts on a door's list: every user with a grant on that door whose account was disabled, or whose grant on that door was revoked, **within the last 24 hours** (`users.updated_at`, `access_grants.revoked_at`). A credential lives 60 s and a door counts as offline after 10 minutes, so older entries add nothing, and the window keeps lists far below the 256-entry limit. `version` is `door_devices.policy_version`.

### Access-log batch (door pushes)

`POST /api/v1/doors/{door_id}/logs` with header `X-CE-Tag` (label `ce-logbatch/v2`). Body:

```json
{"type":"log-batch","door_id":"<uuid>","boot_id":3,"uptime_ms":812345,
 "records":[{"seq":41,"boot_id":3,"uptime_ms":790001,"event":"granted","reason":"OK",
             "user_id":"<uuid|null>","credential_id":"<uuid|null>","rssi":-58,"offline":false}]}
```

The backend forwards body and tag to `POST /internal/v1/log-batches/verify`, inserts the returned rows into `access_events` with `ON CONFLICT (device_id, device_sequence) DO NOTHING`, and answers the door `{"ack_up_to": 41, "accepted": n, "duplicates": m}`. The door deletes records up to `ack_up_to` from flash only after that answer.

## Door-side storage rules (EEE firmware)

- A record is written to flash (fsync) before the door reports the result over BLE.
- `seq` is per device, starts at 1, and is never reused: the next `seq` is persisted before the record that uses it.
- A torn last record after a power cut is discarded at boot.
- Queue capacity and behaviour when full are an EEE decision (suggestion: keep the newest, count dropped records in a status field).
- The revocation list is persisted; the challenge ring and the replay set are not (a reboot invalidates every outstanding credential).
- Re-flashing or replacing a door's storage resets `seq` to 1. Such a door must be registered as a **new** `door_devices` row (new `device_id`, new key provisioning); otherwise its new records would collide with old `(device_id, device_sequence)` pairs and be dropped as duplicates.

## Time

The door has no clock. Each record carries `(boot_id, uptime_ms)`; each batch carries the door's current `(boot_id, uptime_ms)`. For records of the current boot the CE service reconstructs `occurred_at_device = received_at - (batch.uptime_ms - record.uptime_ms)` (`time_source = device_uptime`). Records written before the last reboot cannot be placed in time; they get the receipt time and `time_source = server_receipt` and should be ordered by `device_sequence`.

## Tested

`services/security/tests/test_sync.py` (20 disconnect cycles, 5 power cuts, lost acks: no record lost or duplicated) and `tests/integration/ce_access_flow`.
