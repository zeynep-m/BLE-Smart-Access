# Event contract

Status: **proposed by CE** for the door-side access events. Needs review from SW (owner of `access_events`) and EEE.

## Door record (in flash and in log batches)

| Field | Type | Meaning |
|---|---|---|
| `seq` | int ≥ 1 | per-device sequence, never reused |
| `boot_id` | int | increments at every boot |
| `uptime_ms` | int | milliseconds since that boot |
| `event` | `granted` \| `denied` | |
| `reason` | string | door reason name (`OK`, `TOO_FAR`, ... see [credentials](../credentials/README.md)) |
| `user_id` | UUID \| null | only set after the signature verified; never an unauthenticated value |
| `credential_id` | UUID \| null | same rule |
| `rssi` | number \| null | dBm measured by the door |
| `offline` | bool | door was offline when it decided: mandatory review |

## Row produced for `access_events`

`POST /internal/v1/log-batches/verify` turns each record into:

| Column | Source |
|---|---|
| `event_id` | `uuid5(6f0f5c1e-2b7a-4c55-9a43-0c3e5d1b7a10, "<device_id>:<seq>")`: the same record always gets the same id, so retries are idempotent |
| `door_id`, `device_id` | from the backend's route and `door_devices` |
| `device_sequence` | `seq` |
| `user_id` | `user_id` |
| `credential_ref` | `credential_id` |
| `decision` | `event` (`granted` / `denied`, matching the CHECK constraint) |
| `reason_code` | `reason` |
| `occurred_at_device` | reconstructed time, see [offline-sync](../offline-sync/README.md#time) |
| `time_source` *(new)* | `device_uptime` or `server_receipt` |
| `rssi_dbm` *(new)* | `rssi` |
| `offline_review_required` *(new)* | `offline` |
| `device_boot_id` *(new)* | `boot_id` |

Columns marked *new* are requested in [ce-schema-requests](../../docs/architecture/ce-schema-requests.md). Until they exist the backend can ignore them, but the dashboard then cannot show which events need review.

When a `granted` event references a credential in `credential_issuances`, the backend may set that row to `consumed` with `consumed_at = occurred_at_device`.

## Credential-request decisions

Every policy decision (ALLOW and DENY) should be recorded by the backend, because the risk model and the dashboard need the denials too, and `credential_issuances` only holds ALLOWs. Proposed table `access_decisions` in the schema requests.

## Use by the risk model

`services/analytics-assistant` reads these rows through the backend API (never PostgreSQL directly) and maps them with `ce_analytics.sources.from_access_events`.
