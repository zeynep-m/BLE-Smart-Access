# ADR-0002: Credential version 1 with u32 bleIds (80 bytes)

- Status: Proposed (supersedes the earlier "credential v2, UUID, 104 bytes" draft)
- Owner: Computer Engineering (Umut, Süleyman)
- Reviewers: Software Engineering (Yiğit: contract), EEE (firmware, BLE MTU)
- Affected contracts: `contracts/credentials`, `contracts/api/openapi.yaml`, `contracts/ble`

## Context

An earlier CE draft put raw UUIDs in a 104-byte credential. The merged API contract (0.3.x) and migrations 0002/0003 instead give every user and door an immutable u32 `ble_id` and define the credential as 80 bytes with those ids, a 16-byte challenge and a 16-byte nonce that is the `credentialId`.

## Decision

CE follows the merged contract. Layout in `contracts/credentials`. Door keys derive from the door's bleId (`ce-door-key/v1/<decimal>`), `key_id = ce-door-key/v1`. The earlier UUID layout and the labels `*/v2` are dropped. Database UUIDs never reach a door.

## Consequences

- Smaller BLE payload: 80 bytes raw, 107 characters in base64url. The ATT MTU still has to be negotiated above the default 23 bytes or long writes used (OQ-7).
- The door's revocation list holds 4-byte ids: 256 entries use 1 KB (door state about 2.7 KB, measured by the host test).
- Logs from a door identify users by bleId; the backend maps them to UUIDs.
- The backend must keep `ble_id` immutable and never reuse it.
