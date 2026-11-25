# ADR-0002: Credential version 2 carries UUIDs (104 bytes)

- Status: Proposed
- Owner: Computer Engineering (Umut, Süleyman)
- Reviewers: Software Engineering (schema, app), EEE (firmware, BLE MTU)
- Affected contracts: `contracts/credentials`, `contracts/ble`

## Context

The first CE prototype used 32-bit user and door ids in an 80-byte credential. The shared schema (`0001_initial_schema.sql`) uses UUIDs for `users`, `doors`, `door_devices` and `credential_issuances`. A mapping table between UUIDs and small integers would be one more thing to keep consistent on the backend and on every door.

## Decision

Credential version `0x02` stores the raw 16-byte UUIDs: 104 bytes in total (layout in `contracts/credentials`). The 16-byte nonce doubles as `credential_issuances.credential_id`. Per-door keys are derived from the door UUID (`ce-door-key/v2/<uuid>`), and `key_id = ce-door-key/v2` is what the database stores.

## Consequences

- No id mapping anywhere; door logs carry the same ids as the database.
- 24 more bytes over BLE: 104 bytes raw, 140 characters in base64. Either way the ATT MTU must be negotiated above the default 23 bytes (iOS normally negotiates 185+); EEE must accept it on the ESP32-C3 or support long writes.
- The door's revocation list holds 16-byte ids: 256 entries use 4 KB of RAM (door state about 5.8 KB in total, measured by the host test).
- Version 1 credentials are rejected (`BAD_FORMAT`).
