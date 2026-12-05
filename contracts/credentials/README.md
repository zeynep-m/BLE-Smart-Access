# Credential contract

Status: **CE implementation of the credential format in `contracts/api/openapi.yaml` (0.3.x)**. The OpenAPI file is the source of truth for the HTTP shapes (`AccessCredential`, `ReasonCode`, `Schedule`); this file adds the byte layout, keys and door checks that only CE and EEE need. Where CE had to add something the contract does not say, it is listed in [ce-contract-proposals](../../docs/architecture/ce-contract-proposals.md).
Decision record: [ADR-0002](../../docs/decisions/ADR-0002-credential-v1-bleid.md).

## What a credential is

A credential authorizes **one** access attempt at **one** door. The CE Access Policy Engine issues it after it has evaluated the user's account, the door, the user's grants, the schedule and the one-credential-per-user rule. The door does not evaluate policy; it verifies what the CE service signed. JWTs never travel over BLE.

## Binary layout: version 1, 80 bytes, big-endian

| Offset | Size | Field | Notes |
|---:|---:|---|---|
| 0 | 1 | `version` | `0x01` |
| 1 | 1 | `flags` | `0x00`, reserved |
| 2 | 4 | `user bleId` | `users.ble_id` (u32, immutable) |
| 6 | 4 | `door bleId` | `doors.ble_id` (u32, immutable) |
| 10 | 16 | `challenge` | the door's `deviceChallenge` |
| 26 | 16 | `nonce` | random; as 32 lower-case hex characters it is `credentialId` |
| 42 | 4 | `issuedAt` | unix seconds; informational, the door has no clock |
| 46 | 2 | `ttl` | `60`; informational |
| 48 | 32 | `tag` | `HMAC-SHA256(door_key, bytes[0..48))` |

`blob` in the API is this value in base64url without padding (107 characters). `deviceChallenge` is 16 bytes in base64url (22 characters). Both are decoded strictly: padding, other alphabets or a wrong length are `INVALID_REQUEST`. The credential must never be logged or stored in plaintext.

## Credential ID: hex on the door, UUID in the database

The 16-byte `nonce` is the credential's identity. It has two spellings of the same bytes:

| Where | Form | Example |
|---|---|---|
| BLE log records, door, `IssuedCredential.credential_id` (API `credentialId`) | 32 lower-case hex | `0123456789abcdef0123456789abcdef` |
| `credential_issuances.credential_id`, `access_events.credential_ref` | UUID | `01234567-89ab-cdef-0123-456789abcdef` |

Conversion is only re-formatting (`uuid.UUID(hex=...)` and `.hex`), done in one place: `ce_security.protocol.keys.credential_id_to_uuid` / `credential_uuid_to_id`. The CE service already returns `issuance.credential_id` and the verified log events' `credential_ref` as UUIDs, so the backend can match a granted event to its issuance with `credential_issuances.credential_id = access_events.credential_ref` without converting anything. The UUID is not a valid RFC 4122 version/variant (it is random bytes); store it in a `uuid` column, do not validate the version.

## Keys

- One **master key** in the CE security service (`CE_MASTER_KEY`, 32 bytes, secret store; never in Git or PostgreSQL).
- `door_key = HMAC-SHA256(master_key, "ce-door-key/v1/<door bleId in decimal>")`, provisioned once to the ESP32-C3 (encrypted NVS / eFuse per the report). A stolen door exposes only its own key. The backend obtains it at provisioning time from `POST /internal/v1/doors/key`.
- `key_id = "ce-door-key/v1"` is stored with each issuance. Key material is never stored in the database.
- Revocation lists and log batches use `X-CE-Tag = hex(HMAC-SHA256(door_key, label + "\n" + body))` with labels `ce-revlist/v1` (backend → door) and `ce-logbatch/v1` (door → backend). The door's revocation-list fetch carries `ce-revreq/v1` over `"<door bleId>\n<nonce>"`, and the backend's answer to a log upload carries `ce-logack/v1` over `"<door bleId>\n<ackUpTo>\n<hex SHA-256 of the batch>"`. There is no timestamp in the MAC; freshness is handled as described in [offline-sync](../offline-sync/README.md).

## Lifetime without a clock

The ESP32-C3 has no real-time clock. Freshness comes from the door's **rotating challenge**: a new random 16-byte value every 20 s, current and two previous accepted, so a credential works for at most 60 s after it was requested and never survives a door reboot. `issuedAt`/`ttl` are for audit only.

## Door checks, in order

Implemented twice and kept identical by shared test vectors: `firmware/esp32-c3/components/ce_verify` (C) and `services/security/ce_security/sim/door.py` (Python).

| Order | Code | Reason | Meaning |
|---:|---:|---|---|
| 1 | 1 | `BAD_FORMAT` | not 80 bytes, wrong version or flags |
| 2 | 2 | `TOO_FAR` | RSSI measured by the door below threshold (default −70 dBm until calibrated, CE-T12) |
| 3 | 3 | `WRONG_DOOR` | credential issued for another door |
| 4 | 4 | `STALE_CHALLENGE` | challenge no longer in the ring |
| 5 | 5 | `BAD_SIGNATURE` | tag does not verify |
| 6 | 6 | `REVOKED` | user bleId is on the last synchronized revocation list |
| 7 | 9 | `OFFLINE_NOT_ALLOWED` | door offline and offline mode disabled (**proposed**, not in the contract enum yet) |
| 8 | 7 | `REPLAYED` | nonce already accepted |
| 9 | 8 | `RATE_LIMITED` | too many credentials against one challenge |
| — | 0 | `OK` | relay energised |

Codes 0–8 are the contract's; new codes are appended, never renumbered.

## Policy reasons (credential request)

Exactly the contract's issuance set, in check order: `OK`, `INVALID_REQUEST`, `USER_UNKNOWN`, `USER_INACTIVE`, `USER_REVOKED`, `DOOR_UNKNOWN`, `NO_PERMISSION`, `OUTSIDE_SCHEDULE`, `OUTSTANDING_CREDENTIAL`. A disabled door or a door without an active device is `DOOR_UNKNOWN`; a malformed schedule is `NO_PERMISSION` (fail closed), both with an explanatory `detail` field. Decision values are `GRANTED` / `DENIED`.

## Grants and schedules

- A grant is one `access_grants` row; `access_role` is only a label. The engine has no role-based rules (that would need a role definition in the schema).
- `schedule_rule` follows the contract's `Schedule`: `{"days":["MON",...,"SUN"],"startTime":"08:00","endTime":"20:00","timezone":"Europe/Istanbul"}`. `{}` or an omitted schedule means 24/7. `endTime` before `startTime` is an overnight window. Anything else (old formats, unknown fields, `null`) is invalid and the grant is ignored.
- `door_devices.policy_version` is bumped by the backend whenever a user with a grant on that door is revoked or disabled; it is the revocation-list version.

## One outstanding credential per user

The engine refuses a new credential while the user's previous one is unexpired (`OUTSTANDING_CREDENTIAL`); the partial unique index `one_issued_credential_per_user_idx` is the race guard. Known limitation: no credential for a second door within 60 s ([OQ-1](../../docs/architecture/ce-open-questions.md)).

## Revocation

The backend refuses new credentials immediately; doors learn through the signed revocation list on their next sync. A credential issued before the revocation may still open a door that has not synced: a bounded, documented risk. See [offline-sync](../offline-sync/README.md).
