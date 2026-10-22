# ADR-0004: What the BLE contract needs from CE

- Status: Proposed: input for `contracts/ble/ble-contract.md` (owned by SW and EEE)
- Owner: Computer Engineering (Süleyman)
- Reviewers: Software Engineering (Zeynep, Bilgecan), EEE (Selin)
- Affected contracts: `contracts/ble`

The current BLE draft defines the GATT service and a JSON request/response. Repository rule 4 asks the BLE contract to explain the rotating challenge, nonce, timestamp, HMAC input and replay handling. CE proposes these additions; it does not edit the draft itself.

## 1. Advertisement / readable challenge

Before requesting a credential the app must learn the door id and the current challenge. Proposal: the **Device status** characteristic (`...0004`, Read/Notify) returns

```json
{"version": 1, "type": "door_status", "door_id": "<uuid>", "challenge": "<32 hex>"}
```

and notifies when the challenge rotates (every 20 s). Optional for iOS background operation: an iBeacon frame so iOS wakes the app near a door (OQ-5).

## 2. Unlock request carries the credential

Keep the draft's request and put the CE credential in `credential` as base64 (140 characters):

```json
{"version": 1, "type": "unlock_request", "request_id": "<uuid>", "credential": "<base64 of 104 bytes>"}
```

The request is about 230 bytes: negotiate a larger ATT MTU or use a long write (ADR-0002).

## 3. Response reasons

Keep the draft's codes for the app and add the door's precise reason for logs and support:

```json
{"version": 1, "type": "unlock_result", "request_id": "<uuid>", "result": "denied",
 "reason": "expired_credential", "door_reason": "STALE_CHALLENGE"}
```

| Door reason (code) | Draft `reason` |
|---|---|
| `OK` (0) | `null`, result `granted` |
| `BAD_FORMAT` (1) | `invalid_payload` |
| `TOO_FAR` (2) | `not_authorized` (suggest adding `too_far` so the app can say "come closer") |
| `WRONG_DOOR` (3), `BAD_SIGNATURE` (5), `REVOKED` (6), `REPLAYED` (7), `OFFLINE_NOT_ALLOWED` (9) | `not_authorized` |
| `STALE_CHALLENGE` (4) | `expired_credential` |
| `RATE_LIMITED` (8) | `device_busy` |

## 4. Replay handling and identifiers

- Replay protection comes from the credential (rotating challenge + single-use nonce), not from `request_id`.
- The advertisement contains the door id and a random challenge only, never anything that identifies a user or a phone.
- The door measures RSSI itself during the write; the app never reports it.
- "Timestamp": the credential carries `issued_at`, but the door enforces freshness through the challenge because it has no RTC.
