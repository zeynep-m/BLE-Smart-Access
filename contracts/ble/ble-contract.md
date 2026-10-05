# BLE contract

Status: draft for agreement with Selin and CE.

## Transport

- Bluetooth Low Energy GATT.
- Service UUID: `7f2a0000-7b4e-4c1a-9d8f-000000000001`
- Access request characteristic UUID: `7f2a0000-7b4e-4c1a-9d8f-000000000002`
	- Properties: Write
- Access response characteristic UUID: `7f2a0000-7b4e-4c1a-9d8f-000000000003`
	- Properties: Notify
- Device status characteristic UUID: `7f2a0000-7b4e-4c1a-9d8f-000000000004`
	- Properties: Read, Notify

UUIDs are reserved for this project and are not production signing keys or credentials.

## Request and response

Payloads are UTF-8 JSON. Fields are required unless marked optional.

Request:

```json
{
	"version": 1,
	"type": "unlock_request",
	"request_id": "uuid",
	"credential": "short-lived-credential"
}
```

Response:

```json
{
	"version": 1,
	"type": "unlock_result",
	"request_id": "uuid",
	"result": "granted",
	"reason": null
}
```

`result` is one of `granted`, `denied`, or `error`. `reason` is `null` for a granted request and is a stable machine-readable code otherwise: `invalid_payload`, `expired_credential`, `not_authorized`, `device_busy`, or `internal_error`.

## Behavior

1. The client scans for the service UUID and connects to the access point.
2. The client subscribes to the response characteristic before writing a request.
3. The client writes one request and waits for exactly one response with the same `request_id`.
4. The access point must respond within 5 seconds; the client treats a timeout as `device_busy` locally.
5. Retries use a new `request_id`; clients must not replay a request with the same identifier.
6. Credentials are short-lived and must never be logged or persisted in plaintext.

## Compatibility rules

- `version` is an integer. Additive fields are allowed; removing or changing field meaning requires a version bump.
- Unknown response reasons are handled as `internal_error` by clients.
- Changes to UUIDs, payload fields, timeout, or error codes require agreement from the BLE owners and a pull request calling out the interface change.
