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

## Provisioning (door identity and key)

At boot the firmware reads `door_ble_id`, `device_ref` and the 32-byte `door_key` from NVS namespace `door`. If any value is missing, the log shows `NOT PROVISIONED`, the device status reports `"state":"error"`, and no unlock is possible.

Copy `provision/door.csv.example` to `provision/door.csv` and fill in the values (`door.csv` and `*.bin` are git-ignored; never commit a key). Then:

    python $IDF_PATH/components/nvs_flash/nvs_partition_generator/nvs_partition_gen.py generate provision/door.csv provision/door_nvs.bin 0x6000
    python $IDF_PATH/components/partition_table/parttool.py --port <PORT> write_partition --partition-name=nvs --input provision/door_nvs.bin

Development uses plaintext NVS with test keys only. NVS encryption and real door keys come at EEE-T13 (eFuse), before the demo.

## End-to-end unlock test (EEE-T7 / EEE-T9)

`tools/unlock_test.py` lets a Mac play the phone: it scans for the door, reads
status and challenge, builds a credential with the **test** door key from
`provision/door.csv` (via `tools/make_test_credential.py`), writes the unlock
request and prints the door's answer. Test tooling only; never use it with a
real door key.

```
python3 -m venv ~/esp/bletest-venv
~/esp/bletest-venv/bin/pip install bleak
cd firmware/esp32-c3
~/esp/bletest-venv/bin/python tools/unlock_test.py            # one unlock
~/esp/bletest-venv/bin/python tools/unlock_test.py --replay   # same request twice
~/esp/bletest-venv/bin/python tools/unlock_test.py --stale    # wait 65 s, then unlock
```

Disconnect any phone (nRF Connect) first; the door accepts one connection.

### Results on hardware (2026-12-03)

Setup: ESP32-C3 Super Mini, provisioned with door_ble_id=1 / device_ref=1 and a
test key, relay module on GPIO10, **no solenoid**, MacBook at ~0.5 m.

| Test | Expected | Door log | Relay |
|---|---|---|---|
| Valid credential | granted | `ce_verify reason=0`, `granted/null` | ON 3000 ms, then OFF on its own |
| Same request sent again | denied / replayed_request | `reason=7`, `denied/replayed_request` | stayed OFF for the 2nd request |
| Challenge older than 60 s | denied / expired_credential | `reason=4`, `denied/expired_credential` | not switched |
| Malformed request (36 B, from nRF Connect) | error / invalid_payload | `error/invalid_payload` | not switched |

Observations:
- Request received → result notified: about 10–20 ms on the door (log
  timestamps have 10 ms resolution). This is door-side time only, not phone
  end-to-end latency.
- The client disconnected before the 3 s pulse ended; the relay still turned
  off on schedule (one-shot timer, independent of the connection).
- RSSI at ~0.5 m: −37 to −40 dBm (threshold still −100 until calibration, OQ-9).

Not yet tested: solenoid load, GPIO10 boot behaviour with the relay, real door
key / NVS encryption (EEE-T13), phone app end-to-end latency, RSSI calibration.
