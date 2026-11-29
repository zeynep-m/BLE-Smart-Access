# ESP32-C3 firmware

BLE device and lock-control firmware (EEE).

## Toolchain

- Target: ESP32-C3
- Framework: ESP-IDF v5.5.3 (all EEE developers must use the same version)
- Language: C/C++
- Cryptography: mbedTLS (bundled with ESP-IDF) and the ESP32-C3 HMAC peripheral
- BLE host stack: NimBLE

## Development commands

Run in every new terminal before using `idf.py`:

    . $HOME/esp/esp-idf/export.sh

Build and flash from this folder (replace `<PORT>`, e.g. `/dev/cu.usbmodem*` on macOS or `COMx` on Windows):

    idf.py set-target esp32c3
    idf.py build
    idf.py -p <PORT> flash monitor

Exit the monitor with `Ctrl+T` then `Ctrl+X`.

## Troubleshooting

- `idf.py: command not found`: run the export command above in this terminal.
- Port busy (`Errno 35`): another monitor is using the port; run `pkill -f idf_monitor`.
- Board stays in "waiting for download": press reset or reconnect USB.

## Status (EEE-T2 BLE skeleton)

Implemented (BLE contract SW-T5):

- GATT service and the request, response, status and challenge characteristics
- Challenge: 16 random bytes, rotated every 20 s, base64url (22 characters)
- Advertisement: flags + service UUID + manufacturer data (0xFFFF + door bleId, u32 big-endian), 29/31 bytes; name in the scan response

Not implemented yet: credential verification (`ce_verify`), relay/GPIO, log storage, key and id provisioning (ids are test value 1), Wi-Fi sync. Every unlock request is currently answered with `error` / `internal_error`.

## Hardware measurements

| Date | Phone / app | Negotiated MTU | Prepared write | Response notify |
|---|---|---|---|---|
| 2026-11-29 | iPhone, nRF Connect | 256 | 309-byte request received complete | 131 bytes, one notification, rc=0 |

The MTU of 256 is the NimBLE preferred MTU on the device side. To be repeated with the team's mobile app (EEE-T10).
