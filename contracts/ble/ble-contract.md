# BLE contract

Status: draft for agreement with EEE and CE (SW-T5). The challenge format and
lifetime require explicit confirmation from CE; transport/MTU behavior requires
verification on ESP32-C3 hardware.

This document defines the BLE transport and wire format shared by the mobile
client, ESP32-C3 access device, and security layer. It does not define the
credential-signing algorithm or authorization policy.

The BLE credential is CE credential version 1: an opaque 80-byte value,
encoded as base64url without padding when carried in JSON. Its internal binary
layout is owned by CE; the transport exposes only the credential blob and the
logical door binding.

## Transport

- Bluetooth Low Energy GATT.
- Service UUID: `7f2a0000-7b4e-4c1a-9d8f-000000000001`
- Access request characteristic UUID: `7f2a0000-7b4e-4c1a-9d8f-000000000002`
  - Properties: Write
- Access response characteristic UUID: `7f2a0000-7b4e-4c1a-9d8f-000000000003`
  - Properties: Notify
- Device status characteristic UUID: `7f2a0000-7b4e-4c1a-9d8f-000000000004`
  - Properties: Read, Notify
- Challenge characteristic UUID: `7f2a0000-7b4e-4c1a-9d8f-000000000005`
  - Properties: Read

UUIDs are reserved for this project and are not production signing keys or credentials.

## Discovery and identifiers

- The access device advertises the service UUID as a GATT peripheral. The mobile
  client acts as the central.
- The device advertisement must not contain credentials, access grants, user
  identifiers, or other sensitive data. The door `bleId` in the manufacturer
  data and the local name are identifiers for discovery and display only, not
  authorization signals.

### Advertisement layout

The advertising packet carries three AD structures (29 of 31 bytes):

| AD structure | Length byte | AD type | Data | Bytes |
|---|---|---|---|---|
| Flags | `0x02` | `0x01` | `0x06` (LE General Discoverable, BR/EDR not supported) | 3 |
| Complete list of 128-bit service UUIDs | `0x11` | `0x07` | service UUID `7f2a0000-7b4e-4c1a-9d8f-000000000001`, little-endian as required by the Core Specification | 18 |
| Manufacturer specific data | `0x07` | `0xFF` | company ID `0xFFFF` (reserved for testing), then the logical door `bleId` as 4 bytes **big-endian** | 8 |

- The company ID is written in the usual BLE byte order (little-endian); for
  `0xFFFF` both orders give `FF FF`. The 4 bytes that follow are the door
  `bleId` in big-endian order, for example `bleId` 987654321 (`0x3ADE68B1`) is
  sent as `3A DE 68 B1`.
- The advertised identifier is the logical door's `bleId` (`door_ble_id`), not
  `device_ref`. A replaced device keeps advertising the same door `bleId`.
- The complete local name (AD type `0x09`) is sent in the scan response, not in
  the advertising packet. It is the door's `bleLocalName` from the backend and
  is used only for display and diagnostics.
- Service data (AD type `0x21`) is not used: it repeats the 128-bit service UUID
  and would make the packet 43 bytes, over the 31-byte limit.
- A client ignores manufacturer data with a company ID other than `0xFFFF` or a
  length other than 6 data bytes, and treats a `bleId` of `0` as invalid.
- `device_ref` is the unsigned 32-bit identifier of the physical access device.
  It is in the range `1` through `4294967295` and is provisioned once during
  registration.
- Door `bleId` is the unsigned 32-bit immutable identifier of the logical door.
  It is in the range `1` through `4294967295`.
- The backend UUID values used in database rows are not sent over BLE. The
  firmware stores `device_ref` and the door `bleId` provisioned by the backend.
- Neither identifier is proof of authorization. Authorization still requires
  a valid, short-lived credential bound to the challenge and logical door.
  The credential does not bind to a replaceable physical device.
- No user identifier or stable mobile-device identifier is sent in the BLE
  request.

## Challenge and replay handling

The challenge characteristic is read after the client connects. The response
is a UTF-8 JSON object:

```json
{
  "version": 1,
  "type": "challenge",
  "challenge": "base64url-22-character-challenge"
}
```

- `challenge` is the opaque 16-byte value that is copied into the CE credential
  and encoded with base64url without padding, producing 22 characters.
- The door rotates challenges every 20 seconds, keeps the current challenge and
  the two previous challenges, and invalidates the ring after reboot, as
  specified by the credential contract.
- The challenge ring is not the single-use mechanism: the credential nonce is
  single-use and the door rejects a nonce that it has already accepted.
- The ESP32-C3 has no battery-backed RTC, so challenge freshness is measured
  with the device timer. The client must read a fresh challenge before each
  retry.

## Request and response

Payloads are UTF-8 JSON. Fields are required unless marked optional.

Request:

```json
{
  "version": 1,
  "type": "unlock_request",
  "request_id": "550e8400-e29b-41d4-a716-446655440000",
  "device_ref": 123456789,
  "door_ble_id": 987654321,
  "credential": "base64url-107-character-credential"
}
```

Request field constraints:

- `version` is the integer protocol version. The current version is `1`.
- `type` is exactly `unlock_request`.
- `request_id` is a UUID generated by the client for this presentation. It must
  be fresh for every request, including retries.
- `device_ref` and `door_ble_id` are the u32 BLE identifiers described above.
- `credential` is the opaque, short-lived credential produced by the
  credential-issuance flow. Its internal fields and signature are defined by
  the CE credential contract. For credential version 1, the credential carries
  the logical door `bleId`, a 16-byte challenge, a single-use nonce, and an
  HMAC-SHA256 tag. Its challenge must be the current challenge or one of the
  two previous challenges retained by the door.

Response:

```json
{
  "version": 1,
  "type": "unlock_result",
  "request_id": "550e8400-e29b-41d4-a716-446655440000",
  "result": "granted",
  "reason": null
}
```

Response field constraints:

- `version` is the protocol version used for the response.
- `type` is exactly `unlock_result`.
- `request_id` matches the request that caused the response.
- `result` is one of `granted`, `denied`, or `error`.
- `reason` is `null` for a granted request and is a stable machine-readable
  code otherwise: `invalid_payload`, `expired_credential`,
  `not_authorized`, `replayed_request`, `device_busy`, or `internal_error`.
- The precise device reason is retained in the door access log and is not
  exposed as an additional BLE response field. The mapping to the app-facing
  `reason` is: `BAD_FORMAT` to `invalid_payload`,
  `STALE_CHALLENGE` to `expired_credential`, `REPLAYED` to
  `replayed_request`, `RATE_LIMITED` to `device_busy`, and all other
  rejections to `not_authorized`.

The device status characteristic uses UTF-8 JSON:

```json
{
  "version": 1,
  "type": "device_status",
  "device_ref": 123456789,
  "door_ble_id": 987654321,
  "state": "ready"
}
```

- `state` is one of `ready`, `busy`, or `error`.
- `door_ble_id` is the logical door `bleId` provisioned on the device. It must
  equal the `bleId` in the advertisement's manufacturer data. The firmware
  always sends it; it was added as an additive field, so clients built before
  it was added ignore it.

A status message is informative only; it does not grant access or replace the
unlock response.

## MTU and message framing

The default BLE ATT/notification size is not assumed to be sufficient for all
payloads. The CE credential is currently defined outside this document and may
be large enough that compact JSON plus framing exceeds the default MTU.

- The client and device must exchange MTUs after connecting.
- The request characteristic must support BLE long writes/prepared writes when
  the request exceeds a single write. The mobile implementation may prepare and
  queue the full write through the OS.
- The device firmware must support receiving the transport's configured
  prepared-write or chunking mechanism and must reject incomplete or malformed
  writes.
- The response is sent through Notify and must fit the agreed maximum notification
  size. If it does not fit at the minimum supported MTU, the teams must replace
  or compact the response representation with a binary format rather than an
  implementation-specific split.
- JSON is the protocol representation for version 1 only where the negotiated
  MTU and EEE measurement confirm that it fits. A future binary-format change
  requires a version bump.
- The exact prepared-write support, notification maximum, and MTU minimum must
  be measured during the ESP32-C3/iOS hardware test rather than assumed.

## Device identity and lifecycle

- `device_ref` maps to the `device_ref` value of the door's current active
  `door_devices` row. The internal `door_devices.device_id` UUID is backend-only
  and is not sent over BLE.
- The backend assigns `device_ref` during device provisioning. It is unique and
  immutable for the lifetime of the device.
- Door `bleId` is immutable and is assigned to the logical door by the backend.
- The mobile app validates `device_ref` and `door_ble_id` before sending an unlock
  request. Unknown or mismatched identifiers are rejected. In particular, the
  app compares the `door_ble_id` from the device status with the `bleId` it saw
  in the advertisement, and stops if they differ.
- The app maps the door `bleId` to a door from the backend's door list for the
  signed-in user, and requests the credential for that door. The BLE
  identifiers never decide access: the backend and CE decide when the credential
  is issued, and the door checks the credential.
- Device replacement revokes the previous device record and registers a new
  record; the previous identifier is not reused.

## Behavior

1. The client scans for the service UUID, reads the door `bleId` from the
   manufacturer data, and shows the doors it recognises (by name from the
   backend; RSSI may be used to sort the list by distance in the UI only). The
   client connects to the door the user chooses.
2. The client performs MTU exchange and rejects unsupported framing.
3. The client subscribes to the response characteristic before writing a request.
4. The client reads the device status characteristic, checks that
   `door_ble_id` matches the advertised `bleId`, and then reads the challenge
   characteristic.
5. The client writes one request containing the credential and waits for exactly
   one response with the same `request_id`. The device checks that the
   credential's logical-door `bleId` matches `door_ble_id`.
6. The access point must respond within 5 seconds; the client treats a timeout
   as `device_busy` locally.
7. A retry reads a fresh challenge and uses a new credential and
   `request_id`. Reusing a credential nonce or request ID must be rejected as
   replayed. A physical device replacement does not invalidate a credential
   solely because the device changed; the credential remains bound to the
   logical door and its accepted challenge window.
8. Credentials and challenges must never be logged or persisted in plaintext.
9. The device rejects malformed JSON, unsupported protocol versions, unknown
   message types, missing required fields, stale challenges, reused credential
   nonces, and reused request IDs with `invalid_payload` or
   `replayed_request` as appropriate. A stale challenge maps to
   `expired_credential`. It must not disclose credential-validation details
   through additional BLE fields.

## Compatibility rules

- `version` is an integer. Additive fields are allowed; removing or changing
  field meaning requires a version bump.
- Unknown response reasons are handled as `internal_error` by clients.
- `device_ref` and `door_ble_id` are identifiers, not access credentials. Their
  stability and uniqueness are provisioned by the backend, and neither may be
  reused after deregistration or replacement.
- Changes to UUIDs, payload fields, identifier encoding, challenge format,
  timeout, MTU assumptions, or error codes require agreement from the BLE
  owners and a pull request calling out the interface change.
