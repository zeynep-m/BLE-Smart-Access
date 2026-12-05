# ADR-0004: What the BLE contract needs from CE

- Status: Accepted in SW-T5 (#17), with the two small fixes CE asked for in its approving review
- Owner: Computer Engineering (Süleyman)
- Reviewers: Software Engineering (Zeynep, Bilgecan), EEE (Selin)
- Affected contracts: `contracts/ble`

The BLE draft (SW-T5) defines the GATT service, `unlock_request` / `unlock_result` and a `device_status` characteristic, and leaves the credential format to CE. CE proposes the following additions; it does not edit the draft itself.

## 1. Where the app reads the challenge (agreed in #17)

A separate **challenge characteristic** (`...0005`, Read):

```json
{"version": 1, "type": "challenge", "challenge": "<22 chars base64url>"}
```

The value is the 16 bytes the credential embeds. The door rotates it every 20 s and accepts the current and two previous ones (60 s). It is not single-use: the credential nonce is. Reading it changes nothing, so nobody can evict other users' challenges by reading repeatedly. There is no `challenge_id`: the challenge is already inside the signed credential. The app reads a fresh challenge before every retry.

## 2. Unlock request carries the credential

`{"version":1,"type":"unlock_request","request_id","device_ref","door_ble_id","credential"}`. `credential` is the API's `blob` (80 bytes, base64url, 107 characters); the request is about 310 bytes, so MTU exchange and long writes are required (OQ-7, measured on hardware). `door_ble_id` may be checked against the credential; the credential is bound to the challenge and the door, not to `device_ref`, so it stays valid when a device is replaced.

## 3. Response reasons

The draft's `reason` values are coarse by design ("must not disclose credential-validation details"), so CE keeps the precise door reason only in the door's own log (`reason` in the log record) and proposes this mapping:

| Door reason (code) | Draft `reason` |
|---|---|
| `OK` (0) | `null`, result `granted` |
| `BAD_FORMAT` (1) | `invalid_payload` |
| `TOO_FAR` (2), `WRONG_DOOR` (3), `BAD_SIGNATURE` (5), `REVOKED` (6), `OFFLINE_NOT_ALLOWED` (9) | `not_authorized` |
| `STALE_CHALLENGE` (4) | `expired_credential` |
| `REPLAYED` (7) | `replayed_request` |
| `RATE_LIMITED` (8) | `device_busy` |

Suggestion: add `too_far` so the app can say "come closer" (RSSI is not secret).

## 4. Replay handling and identifiers

- Replay protection comes from the credential (rotating challenge + single-use nonce), not from `request_id`.
- The door measures RSSI itself during the write; the app never reports it.
- The credential carries `issuedAt`, but freshness is enforced through the challenge because the door has no RTC.
