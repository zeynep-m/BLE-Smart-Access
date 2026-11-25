# Credential contract

Status: **proposed by CE** (CE-T2, CE-T3). Needs review from SW (backend, app) and EEE (firmware) before it is frozen.
Decision record: [ADR-0002](../../docs/decisions/ADR-0002-credential-v2-uuid.md).

## What a credential is

A credential authorizes **one** access attempt at **one** door. The CE Access Policy Engine issues it after it has evaluated the user's account, the door, the user's grants, the schedule and the one-credential-per-user rule (Section 3.2 of the report). The door does not evaluate policy; it only verifies what the CE service signed. JWTs never travel over BLE: the JWT authenticates the app to the backend, the credential authorizes the door operation.

## Binary layout: version 2, 104 bytes, big-endian

| Offset | Size | Field | Notes |
|---:|---:|---|---|
| 0 | 1 | `version` | `0x02` |
| 1 | 1 | `flags` | `0x00`, reserved |
| 2 | 16 | `user_id` | raw bytes of `users.user_id` (UUID) |
| 18 | 16 | `door_id` | raw bytes of `doors.door_id` (UUID) |
| 34 | 16 | `challenge` | copied from the door's BLE advertisement |
| 50 | 16 | `nonce` | random; the same 16 bytes are `credential_issuances.credential_id` |
| 66 | 4 | `issued_at` | unix seconds; informational, the door has no clock |
| 70 | 2 | `ttl_seconds` | `60`; informational |
| 72 | 32 | `tag` | `HMAC-SHA256(door_key, bytes[0..72))` |

The app treats the credential as an opaque 104-byte value and sends it base64-encoded (see [ADR-0004](../../docs/decisions/ADR-0004-ble-access-flow.md)). It must never be logged or stored in plaintext.

## Keys

- The CE security service holds one **master key** (`CE_MASTER_KEY`, 32 bytes, secret store; never in Git or PostgreSQL).
- Per-door key: `door_key = HMAC-SHA256(master_key, "ce-door-key/v2/<door_id as lower-case UUID>")`. Provisioned to the ESP32-C3 once at installation and kept in encrypted NVS (eFuse/Flash Encryption per report Section 3.3). A stolen door exposes only its own key.
- `key_id = "ce-door-key/v2"` is stored in `door_devices.key_id` and `credential_issuances.key_id`. Key material is never stored in the database.
- Revocation lists and log batches use labelled MACs with the same door key: `HMAC-SHA256(door_key, label + "\n" + body)`, labels `ce-revlist/v2` and `ce-logbatch/v2`. Labels keep the three message types from ever being confused.

## Lifetime without a clock

The ESP32-C3 has no real-time clock. Freshness comes from the door's **rotating challenge**: the door generates a random 16-byte challenge every 20 s from its own timer and accepts the current and the two previous ones. A credential is therefore accepted for at most 60 s after it was requested, and every credential becomes invalid when the door reboots. `issued_at` and `ttl_seconds` are carried for audit and for the report's "nonce and timestamp" requirement; the door does not rely on them.

## Door checks, in order

The door runs these checks and returns the first failure as a one-byte code. Implemented twice and kept identical by shared test vectors: `firmware/esp32-c3/components/ce_verify` (C, on the device) and `services/security/ce_security/sim/door.py` (Python simulator).

| Order | Code | Reason | Meaning |
|---:|---:|---|---|
| 1 | 1 | `BAD_FORMAT` | not 104 bytes, wrong version or flags |
| 2 | 2 | `TOO_FAR` | RSSI measured by the door below the calibrated threshold (placeholder −70 dBm until CE-T12) |
| 3 | 3 | `WRONG_DOOR` | credential issued for another door |
| 4 | 4 | `STALE_CHALLENGE` | challenge no longer in the door's ring (over ~60 s, or the door rebooted) |
| 5 | 5 | `BAD_SIGNATURE` | tag does not verify with this door's key |
| 6 | 6 | `REVOKED` | user is on the door's last synchronized revocation list |
| 7 | 9 | `OFFLINE_NOT_ALLOWED` | door is offline and this door is configured to refuse offline access |
| 8 | 7 | `REPLAYED` | this nonce was already accepted |
| 9 | 8 | `RATE_LIMITED` | too many credentials against one challenge; fail closed |
| — | 0 | `OK` | relay energised |

Codes are frozen: new codes are appended, never renumbered.

## Policy reasons (credential request)

Returned by the CE policy engine, in check order. The backend passes them through to the app.

| Reason | Meaning |
|---|---|
| `OK` | credential issued |
| `INVALID_REQUEST` | ids are not UUIDs, challenge is not 32 hex characters, or context does not match the request |
| `USER_UNKNOWN` | no `users` row |
| `USER_INACTIVE` | `users.account_status` is not `active` |
| `USER_REVOKED` | emergency revocation flag set (optional; see the schema requests) |
| `DOOR_UNKNOWN` | no `doors` row |
| `DOOR_DISABLED` | `doors.door_status` is not `active`, or the door has no `door_devices` row with `device_status = 'active'` |
| `NO_PERMISSION` | no `access_grants` row for this user and door that is `active` and inside `valid_from`/`valid_until` |
| `POLICY_INVALID` | every live grant has a malformed (or null) `schedule_rule`; malformed grants are ignored, fail closed |
| `OUTSIDE_SCHEDULE` | a live grant exists but its schedule does not cover now |
| `OUTSTANDING_CREDENTIAL` | the user already holds an unexpired credential |

## Grants and schedules (answers data-model decision 1)

- A grant is one `access_grants` row: user, door, `access_role`, status, validity window and `schedule_rule`. The engine needs no particular role names; `access_role` is a label the dashboard shows. Suggested fixed list for the dashboard: `owner`, `staff`, `student`, `member`, `visitor`.
- `schedule_rule` (JSONB) accepts:
  - `{}` or `{"always": true}`: no time restriction (the column default keeps meaning "any time");
  - `{"days": [1,2,3,4,5], "start": "08:00", "end": "20:00", "time_zone": "Europe/Istanbul"}`: ISO days (Mon = 1), `end` may be `"24:00"`, start after end means overnight;
  - `{"windows": [<window>, ...]}`: allowed if any window matches.
- Policy versioning: `door_devices.policy_version` is bumped by the backend whenever an account with a grant on that door is disabled or a grant on that door is revoked. It is the revocation-list version the door holds. (A grant that simply reaches `valid_until` needs no bump: no new credential is issued after it, and the last one expires within 60 s.)

## One outstanding credential per user

The engine refuses a new credential while `context.outstanding_credential` is unexpired. The backend then inserts the issuance in one transaction that first marks expired `issued` rows as `expired`; the partial unique index `one_issued_credential_per_user_idx` is the race guard. Known limitation: a user cannot get a credential for a second door within 60 s ([open question OQ-1](../../docs/architecture/ce-open-questions.md)).

## Revocation

Two levels (report Section 3.2): the backend refuses new credentials immediately; doors learn through the signed revocation list on their next sync (default at least every minute, and a door older than 10 minutes counts as offline). A credential issued before the revocation may still open a door that has not synced yet: this bounded window is a documented risk. See [offline-sync](../offline-sync/README.md).
