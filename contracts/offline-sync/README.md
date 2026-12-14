# Offline synchronization contract

Status: **CE implementation of the door endpoints in `contracts/api/openapi.yaml`** (`GET /doors/{bleDoorId}/revocations`, `POST /doors/{bleDoorId}/logs`). Fields the contract does not have are marked *proposed* and listed in [ce-contract-proposals](../../docs/architecture/ce-contract-proposals.md). Needs EEE (firmware, flash) review and the advisor sign-off of AD-T1 (OQ-10).
Decision record: [ADR-0003](../../docs/decisions/ADR-0003-hybrid-offline-policy.md).

## The hybrid policy, as implemented

| Report requirement (AD-T1) | How it is met |
|---|---|
| Online verification is the default | Every credential is issued online by the CE policy engine at request time; nothing is pre-issued. |
| Signed, time-limited offline authorization | The credential itself is the signed, time-limited authorization: the door verifies it locally (signature, door id, rotating challenge ≤ 60 s, RSSI, local revocation list) without contacting the backend. |
| Mandatory review of anything approved offline | A door whose last successful sync is older than `max_sync_age` (default 10 min) or that has not synced since boot is **offline**. Every event it records then carries `offline: true` (*proposed* field), which becomes `access_events.offline_review_required = true` when the event is GRANTED. |
| Offline mode can be turned off per door | Door setting `offlineMode`: `enabled` (default) verifies and flags; `disabled` refuses with `OFFLINE_NOT_ALLOWED` while offline. Delivered to the door inside the signed revocation list (`config`, *proposed*), so it needs no extra channel. |

Bounded exposure: a revoked user can open a door only with a credential issued before the revocation, only within its 60 s, and only at a door that has not synced since. In `disabled` mode the exposure is additionally capped at `max_sync_age`.

## Door → backend endpoints (implemented by SW, signed and verified by CE)

The door never talks to the CE service. Both routes are keyed by the door's `bleId`; the backend asks the CE security service to sign or verify (see [ce-security-internal](../api/ce-security-internal.md)).

### Revocation list (door pulls)

`GET /api/v1/doors/{bleDoorId}/revocations?nonce=<32 hex>` with header `X-CE-Tag: hex(HMAC-SHA256(door_key, "ce-revreq/v1\n<door bleId, decimal>\n<nonce>"))`. The nonce (*proposed* query parameter) is fresh random per fetch. The request tag proves the fetch comes from the door (OQ-8, agreed with SW-T35): without it anyone could read who is revoked on a door, or make the backend and CE sign lists on demand. The backend passes it as `request_tag` to the sign call; a wrong tag gets `401` and no list.

Response body, exact bytes as signed (contract `RevocationListMessage` plus the proposed fields):

```json
{"type":"revocation-list","doorId":1,"version":12,"userIds":[2,7],"nonce":"<the door's nonce>","config":{"offlineMode":"enabled","rssiThreshold":-70}}
```

`userIds` are user bleIds, sorted. Header `X-CE-Tag: <hex>`, label `ce-revlist/v1`. The backend gets body and tag from `POST /internal/v1/revocation-lists/sign`.

Door rules: verify the tag before parsing; reject another door's list; reject a `nonce` that is not the one just sent (a captured old list cannot make an offline door look synced; the contract has no other freshness, so this is a proposal); reject a lower version (rollback); at most 256 users; persist before use. Only an accepted list resets the offline clock. A stored list that cannot be read at boot makes the door refuse every credential until the next sync, so a corrupted file can never un-revoke anyone.

Who is on a door's list: every user with a grant on that door whose account was disabled or whose grant was revoked within the last 10 minutes, except a user who is active again with a grant on that door that is valid now (re-grant), and only once 90 s have passed since the change. A door accepts a credential for at most 60 s (3 challenges of 20 s), so until then a credential from the old grant could still open the door, for example outside a more restrictive new schedule (second review of PR #38). A user whose grant on that door was narrowed in place (`PATCH /permissions`: later start, earlier end, or a schedule that is not 24/7 any more; `access_grants.restricted_at`) is also listed for 90 s, so a credential issued under the old rules is refused once the door syncs; after that only the new rules apply, through CE (review of PR #36). More than 256 users: the newest 256 are signed if everyone left out changed more than 90 s ago (none of their credentials can work any more). Otherwise the backend answers `503 REVOCATION_LIST_TOO_LARGE` and signs nothing; the door keeps its old list, and after `max_sync_age` it is offline (with `offlineMode: enabled` it keeps letting valid users in, flagged for review). A revoked user then still gets in only with a credential issued before the revoke and only within its 60 s, the same as at any door that has not synced since the revoke, because CE issues no new credential. `version` is `door_devices.policy_version`. Tested end to end with CE's DoorSimulator (`services/backend/src/device/door.e2e.ce.test.js`).

### Access-log batch (door pushes)

`POST /api/v1/doors/{bleDoorId}/logs` with header `X-CE-Tag` (label `ce-logbatch/v1`). Body (contract `LogBatch`):

```json
{"type":"log-batch","doorId":1,"bootId":3,"uptimeMs":812345,
 "records":[{"seq":41,"bootId":3,"uptimeMs":790001,"event":"GRANTED","reason":"OK",
             "userId":2,"credentialId":"<32 hex|null>","rssi":-58,"offline":false}]}
```

`offline` is *proposed*. The backend forwards body and tag to `POST /internal/v1/log-batches/verify`, inserts the returned rows into `access_events` with `ON CONFLICT (device_id, device_sequence) DO NOTHING`, and answers the door `LogBatchAck` `{"accepted":n,"duplicates":m,"ackUpTo":41}` with header `X-CE-Tag: <ack_tag>` (the `ack_tag` the verify call returned, passed on unchanged). The door deletes records up to `ackUpTo` only if the tag verifies and `ackUpTo` is not larger than the highest `seq` in the batch it sent (OQ-13): `ack_tag = hex(HMAC-SHA256(door_key, "ce-logack/v1\n<door bleId>\n<ackUpTo>\n<hex SHA-256 of the batch body>"))`. Without it, an attacker on the door's Wi-Fi could drop the upload, answer "stored", and the records would be lost. An unsigned or wrong ack leaves the queue untouched for the next sync.

## Door-side storage rules (EEE firmware)

- A record is written to flash (fsync) before the door reports the result over BLE.
- `seq` is per device, starts at 1, and is never reused: the next `seq` is persisted before the record that uses it.
- A torn last record after a power cut is discarded at boot.
- The queue holds 1,000 records. The current firmware overwrites the oldest record when it is full and counts it in `dropped`, which is not sent to the backend. The behaviour when full is still open ([OQ-14](../../docs/architecture/ce-open-questions.md)); the SW proposal is to keep every record that has no signed ack and refuse new electronic unlocks while the queue is full.
- The revocation list is persisted; the challenge ring and the replay set are not (a reboot invalidates every outstanding credential).
- Re-flashing or replacing a door's storage resets `seq` to 1. Such a door must be registered as a **new** `door_devices` row (new `device_id`, the door key provisioned again; under `ce-door-key/v1` it is the same key, because it is derived from the door's bleId, see [OQ-6](../../docs/architecture/ce-open-questions.md)); otherwise its new records would collide with old `(device_id, device_sequence)` pairs and be dropped as duplicates.

## Time

The door has no clock. Each record carries `(boot_id, uptime_ms)`; each batch carries the door's current `(boot_id, uptime_ms)`. For records of the current boot the CE service reconstructs `occurred_at_device = received_at - (batch.uptime_ms - record.uptime_ms)` (`time_source = device_uptime`). Records written before the last reboot cannot be placed in time; they get the receipt time and `time_source = server_receipt` and should be ordered by `device_sequence`.

## Tested

`services/security/tests/test_sync.py` (20 disconnect cycles, 5 power cuts, lost acks: no record lost or duplicated) and `tests/integration/ce_access_flow`.
