# CE requests for the database schema

Status: proposal for SW review, updated for migrations 0001–0003 (`ble_id` columns and the API contract 0.3.x now exist, so the earlier request for them is dropped). CE does not edit `services/backend/migrations/`; Software decides how to apply these. Everything below is additive and optional for the first integration: the CE services work without it, but the listed features stay invisible until it exists.

## Answers to "Decisions needed before approval" (data-model.md)

1. **Role names, schedule representation, policy versioning:** role names are free labels for the engine; schedule format and `policy_version` semantics are in `contracts/credentials` (Grants and schedules). The default `schedule_rule = '{}'` means "any time".
2. **HMAC vs signature, key ids, provisioning, device revocation:** HMAC-SHA256 with per-door derived keys, `key_id = 'ce-door-key/v1'` (ADR-0002, `contracts/credentials`). Provisioning is still open (OQ-6). A revoked device (`device_status = 'revoked'`) should simply get no responses from the backend's door endpoints.
3. **Source of time, offline age, sequence numbers:** the door has no clock; time is reconstructed (`contracts/offline-sync`). Offline age: `max_sync_age` default 10 min. Sequence numbers never reset: per device, persisted, never reused.

## Requested columns and table

```sql
-- 1. Which events were approved while the door was offline (mandatory review, ADR-0003)
ALTER TABLE access_events ADD COLUMN offline_review_required BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE access_events ADD COLUMN reviewed_by_user_id UUID REFERENCES users(user_id);
ALTER TABLE access_events ADD COLUMN reviewed_at TIMESTAMPTZ;

-- 2. How trustworthy occurred_at_device is (the door has no RTC)
ALTER TABLE access_events ADD COLUMN time_source TEXT NOT NULL DEFAULT 'device_uptime'
    CHECK (time_source IN ('device_uptime', 'server_receipt'));
ALTER TABLE access_events ADD COLUMN device_boot_id INTEGER;

-- 3. Signal strength measured by the door (risk model feature, proximity calibration CE-T12)
ALTER TABLE access_events ADD COLUMN rssi_dbm SMALLINT;

-- 4. Per-door hybrid offline policy (ADR-0003): agreed with SW (SW-T35) that
--    doors.offline_mode (enabled|disabled, migration 0005) is the single source.
--    No door_devices column: the setting belongs to the door and survives a device replacement.

-- 5. Every credential-request decision, including denials (dashboard, risk model, audit)
CREATE TABLE access_decisions (
    decision_id UUID PRIMARY KEY,
    user_id UUID REFERENCES users(user_id) ON DELETE RESTRICT,
    door_id UUID REFERENCES doors(door_id) ON DELETE RESTRICT,
    decision TEXT NOT NULL CHECK (decision IN ('granted', 'denied')),
    reason_code TEXT NOT NULL,
    credential_id UUID,
    evaluated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX access_decisions_user_time_idx ON access_decisions (user_id, evaluated_at DESC);
```

Optional: `users.emergency_revoked BOOLEAN NOT NULL DEFAULT FALSE` if administrators need a "revoke now" that is distinct from disabling the account; the engine already supports it as `context.user.revoked` (`USER_REVOKED`).

## Notes on the existing draft

- `access_events.event_id`: the CE service generates it deterministically (uuid5 of device and sequence), so the existing `UNIQUE (device_id, device_sequence)` and the primary key agree on retries.
- `access_events.occurred_at_device NOT NULL`: satisfied by the receipt-time fallback; `time_source` tells the two apart. The API's `AccessLog.occurredAt` is nullable, so the backend can also expose it as null when `time_source = 'server_receipt'`.
- Door log records identify users by `ble_id`; the backend maps them to `users.user_id` (log-batch rows carry `user_ble_id`).
- `credential_issuances.challenge_digest BYTEA`: the CE service returns hex; store with `decode(challenge_digest, 'hex')`.
- `credential_issuances.credential_status = 'consumed'`: the backend learns consumption from the door's log upload (granted event with `credential_ref`), so it is set after the fact.
- `access_grants.revoked_at` and `users.updated_at` are what the backend uses to keep revocation lists to the last 10 minutes; `updated_at` must change when `account_status` changes.
- A re-flashed door restarts its sequence numbers: register it as a new `door_devices` row (see `contracts/offline-sync`).
