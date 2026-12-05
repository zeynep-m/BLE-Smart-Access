# Event contract

Status: **CE implementation of the contract's `LogBatch` / `AccessLog`**. Fields the contract lacks are marked *proposed* ([ce-contract-proposals](../../docs/architecture/ce-contract-proposals.md)).

## Door record (flash and log batches)

| Field | Type | Meaning |
|---|---|---|
| `seq` | int ≥ 1 | per-device sequence, never reused |
| `bootId` | int | increments at every boot |
| `uptimeMs` | int | milliseconds since that boot |
| `event` | `GRANTED` \| `DENIED` | |
| `reason` | string | door reason name (`OK`, `TOO_FAR`, ... see [credentials](../credentials/README.md)) |
| `userId` | u32 bleId \| null | only set after the signature verified |
| `credentialId` | 32 hex \| null | same rule |
| `rssi` | number \| null | dBm measured by the door |
| `offline` | bool (*proposed*) | door was offline when it decided: mandatory review if GRANTED |

## Row produced for `access_events`

`POST /internal/v1/log-batches/verify` turns each record into:

| Column | Source |
|---|---|
| `event_id` | `uuid5(6f0f5c1e-2b7a-4c55-9a43-0c3e5d1b7a10, "<device_id>:<seq>")`: retries are idempotent |
| `door_ble_id`, `device_id` | from the route and `door_devices` |
| `device_sequence` | `seq` |
| `user_ble_id` | `userId` (backend maps it to `users.user_id`) |
| `credential_ref` | `credentialId` as a UUID |
| `decision` | `event`, lower-cased for the CHECK constraint |
| `reason_code` | `reason` |
| `occurred_at_device`, `time_source` | reconstructed time, see [offline-sync](../offline-sync/README.md#time) |
| `rssi_dbm` | `rssi` |
| `offline_review_required` | `offline` AND GRANTED |
| `device_boot_id` | `bootId` |

Columns beyond migrations 0001–0003 are listed in [ce-schema-requests](../../docs/architecture/ce-schema-requests.md). The API shows these rows as `AccessLog` (`source: "device"`, `occurredAt` null when the time cannot be placed).

## Credential-request decisions

Every policy decision (GRANTED and DENIED) should be recorded by the backend (`source: "issuance"`), because the risk model needs the denials too and `credential_issuances` only holds grants.

## Use by the risk model

`services/analytics-assistant` reads `AccessLog` objects through `GET /api/v1/access-logs` (never PostgreSQL) and maps them with `ce_analytics.sources.from_access_logs`.
