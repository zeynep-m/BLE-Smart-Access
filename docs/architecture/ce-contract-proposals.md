# CE additions to the API contract (proposals)

CE implements `contracts/api/openapi.yaml` (0.3.x) as written. These are the places where CE needed something the contract does not say, or chose an interpretation. Each is isolated so it can be dropped or renamed without touching the rest. Owners to decide: Yiğit (contract), Zeynep/Bilgecan (backend), Selin (BLE/firmware).

| # | Proposal | Why | Where in code | If rejected |
|---|---|---|---|---|
| 1 | **`nonce` in the revocation list** (door sends `?nonce=<32 hex>`, the signed body echoes it) | The contract's list has only `version`; an equal-version old list could be replayed to make an offline door look freshly synced | `sync/revocation.py`, `sim/door.py` | door cannot detect a replayed list of the same version; offline age is then unreliable |
| 2 | **`config` in the revocation list** (`offlineMode`, `rssiThreshold`; source `doors.offline_mode`, agreed with SW-T35) | Door settings (`PATCH /doors/{id}/settings`) need a signed path to the door; no other channel exists | `sync/revocation.py`, `ce_set_config()` in firmware | settings must be provisioned by hand or via another channel |
| 3 | **`offline` boolean in log records** | The mandatory review of offline approvals (AD-T1) needs to know the door's state at decision time; the backend cannot infer it | `sync/log_batch.py` | review flag cannot be set; compare `uptimeMs`/sync gaps instead (weaker) |
| 4 | **`OFFLINE_NOT_ALLOWED` (door code 9)** in `ReasonCode` | needed for `offlineMode: disabled`; code 9 is appended, existing codes unchanged | `protocol/reasons.py` | would have to be reported as `REVOKED` (misleading) |
| 5 | **Key endpoint** `POST /internal/v1/doors/key` (CE-internal) | `POST /doors` returns `doorKey`; only CE can derive it from the master key | `api/app.py` | backend would need the master key (not wanted) |
| 6 | ~~Challenge location in BLE~~ **agreed in SW-T5 (#17)**: separate challenge characteristic (`...0005`, Read), rotating every 20 s, accepted for 60 s; no `challenge_id` | — | ADR-0004 | — |
| 7 | ~~Door reason → BLE reason mapping~~ **agreed in SW-T5 (#17)** | — | ADR-0004 | — |
| 8 | ~~Identifier naming~~ **settled in SW-T5 (#17)**: on BLE `device_ref` (device, u32) and `door_ble_id` (door, u32); UUIDs stay in the backend. The credential carries the door bleId only | — | — | — |
| 9 | **`occurredAt` null vs NOT NULL**: door time is reconstructed from uptime; records before a reboot get receipt time and `time_source = server_receipt` | the door has no RTC | `sync/log_batch.py`, schema requests | `occurredAt` would be wrong for those rows |
| 10 | **Risk write-back**: no route for the risk service to store `RiskScore`s; `POST /internal/v1/risk/score` returns them and the backend stores them | contract shows `RiskScore` objects but not who writes them | `analytics-assistant/api.py` | — |
| 11 | ~~**Signed revocation-list fetch** (OQ-8)~~ **agreed with SW (SW-T35)**: door `X-CE-Tag` with label `ce-revreq/v1`, passed as `request_tag` in the existing sign call (no separate endpoint) | — | `sync/revocation.py`, `api/app.py`, `ce_revreq_tag()` | — |
| 12 | **Signed log-upload ack** (OQ-13, found by the MitM tests): the verify call returns `ack_tag`; the backend passes it to the door as `X-CE-Tag` on its `LogBatchAck`, unchanged | an unsigned ack lets an attacker on Wi-Fi make the door delete records nobody stored | `sync/log_batch.py`, `sim/door.py`, `ce_logack_verify()` | records can be lost to an active attacker (Section 7.2 target) |

## Known gaps (not decisions)

- **Role-based rules**: `access_role` is a free label; no evaluation by role is possible without a role definition in the schema.
- **LLM router**: the assistant uses an offline keyword router; the Google AI Studio router is not implemented, so the assistant has not been tested against a real model.
- **Second door within 60 s** (OQ-1), **MTU** (OQ-7), **meaning of "online verification"** (OQ-10): open, see [ce-open-questions](ce-open-questions.md).
