# ESP32-C3 firmware

BLE door controller and lock-control firmware (EEE).

## Toolchain

- Target: ESP32-C3 (Super Mini, 4 MB embedded flash)
- Framework: ESP-IDF v5.5.3 (all EEE developers must use the same version)
- Language: C
- Cryptography: mbedTLS (bundled with ESP-IDF); the ESP32-C3 HMAC peripheral is planned for EEE-T13
- BLE host stack: NimBLE
- Credential verification: CE's `components/ce_verify` (CE-T12, #15)

## Development commands

Run in every new terminal before using `idf.py`:

```
. $HOME/esp/esp-idf/export.sh
```

Build and flash from this folder (replace `<PORT>`, e.g. `/dev/cu.usbmodem*` on macOS or `COMx` on Windows):

```
idf.py set-target esp32c3
idf.py build
idf.py -p <PORT> flash monitor
```

Exit the monitor with `Ctrl+T` then `Ctrl+X`.

### Test-only build option

Until the Wi-Fi sync of the signed revocation list is implemented, the door has never synced, so by default it **refuses every unlock** (`OFFLINE_NOT_ALLOWED` -> `denied` / `not_authorized`). For bench tests only, allow unlocks before the first sync (events are flagged `offline` for review):

```
echo "CONFIG_DOOR_DEV_ALLOW_UNSYNCED=y" >> sdkconfig
idf.py build
```

`sdkconfig` is git-ignored, so the option never reaches the repository; the boot log shows `TEST BUILD: unlocks allowed without a revocation sync` while it is on. Never enable it on a door that is not on the bench.

## Troubleshooting

- `idf.py: command not found`: run the export command above in this terminal.
- Port busy (`Errno 35`): another monitor is using the port; run `pkill -f idf_monitor`.
- Board stays in "waiting for download": press reset or reconnect USB.
- Do not plug the Super Mini into a breadboard with both pin rows on the same side of the centre gap: opposite pins get shorted. Use female jumper wires on the board's pins.

## Status

Implemented and tested on the board (details in "Results on hardware" below):

- BLE contract SW-T5: GATT service with request, response, status and challenge characteristics; advertisement with the door bleId in the manufacturer data (29/31 bytes), name in the scan response
- Challenge: 16 random bytes, a 20 s rotation schedule (ring of 3), base64url
- Request validation against the contract (`main/unlock_req.c`, cJSON): version, type, request_id UUID, device_ref and door_ble_id (u32, must match this door), credential (107 base64url characters, 80 bytes, door id equal to the request's door_ble_id); whitespace and additive fields are accepted; reused request_id -> `replayed_request`
- Credential verification with `ce_verify`; RSSI must be measurable (an unreadable RSSI is refused)
- Access log (EEE-T10): every decision is written to flash before the answer; seq persisted and never reused; an NVS read error stops the log and refuses unlocks
- Lock relay on GPIO10: the off timer is armed before the relay is switched on; if that fails the answer is `error` / `internal_error` and the relay stays off
- Door identity and key from NVS (EEE-T9)

Not implemented yet: Wi-Fi sync (log upload, signed revocation list and door settings), RSSI calibration (threshold is -100 until OQ-9), real door keys with NVS encryption (EEE-T13).

Log records for verified credentials are marked pending before actuation and
finalized after the relay attempt. A relay error is marked separately and
does not prove the relay stayed off; a pending record after a power cut has an
unknown outcome. Future log upload must preserve these distinctions and must
not report either as a confirmed granted unlock. An unreadable log partition is
not erased automatically: unlocks
remain refused until the records are recovered or the storage is deliberately
reset. Records created by older firmware do not contain actuation outcome flags
and cannot be retroactively classified reliably. The outcome mapping needs
agreement before log upload is implemented.

The relay timer and GPIO transitions are synchronized without waiting on a
mutex inside the timer callback. A stale callback is ignored only while a
replacement timer is armed; an unexpected early callback without an armed
timer switches the relay off and disables further requests until restart.
A GPIO error also disables further requests. This is not a hardware safety
cutoff: the timer task or GPIO can still fail, so independent hardware
protection and bench validation are required.

Challenge rotation is advanced under the door mutex when a challenge is read
or a credential is verified, rather than from an ESP timer callback. Missed
20-second periods are applied before either operation, invalidating the
entire old ring after three or more periods. This avoids blocking the timer
task that also dispatches the relay-off callback.
This rotation change has only been host-tested; an ESP-IDF build and board
test are still required.

## Lock driver (hardware)

The relay module (HW-307, JQC-3F-05VDC-C, powered from 5 V) is low-level triggered: IN at 0 V and at 3.3 V both energise it, only a floating IN releases it, so a 3.3 V GPIO cannot drive it directly. It is driven through an NPN stage:

```
GPIO10 --[1 kOhm]--+-- base (2N2222A)
                   |
                [10 kOhm]
                   |
GND ---------------+-- emitter
relay IN ------------- collector
relay VCC -- 5V, relay GND -- GND
```

GPIO10 high = relay on. During reset and boot the pin floats and the 10 kOhm pull-down keeps the relay off.

The 12 V lock circuit is isolated from the ESP32 (no common ground):

```
adapter +12V ---- relay COM
relay NO ---------+---- solenoid +
                  |
              1N4007 (cathode to solenoid +)
                  |
adapter GND ------+---- solenoid -
```

The solenoid lock is power-to-open: without power the bolt stays out (fail-secure).

## Provisioning (door identity and key)

At boot the firmware reads `door_ble_id`, `device_ref` and the 32-byte `door_key` from NVS namespace `door`. If any value is missing, the log shows `NOT PROVISIONED`, the device status reports `"state":"error"`, and no unlock is possible.

Copy `provision/door.csv.example` to `provision/door.csv` and fill in the values (`door.csv` and `*.bin` are git-ignored; never commit a key). Then:

```
python $IDF_PATH/components/nvs_flash/nvs_partition_generator/nvs_partition_gen.py generate provision/door.csv provision/door_nvs.bin 0x6000
python $IDF_PATH/components/partition_table/parttool.py --port <PORT> write_partition --partition-name=nvs --input provision/door_nvs.bin
```

Development uses plaintext NVS with test keys only. For an encrypted door, use the secure provisioning below.

## Secure provisioning (EEE-T13): NVS encryption with the HMAC peripheral

The `nvs` partition (door key, Wi-Fi settings) and the `logs` partition (user ids, credential nonces) are encrypted with XTS-AES keys that the ESP32-C3 derives from an HMAC key in eFuse `BLOCK_KEY0` (purpose `HMAC_UP`). Flash encryption is not needed for this scheme. Config: `sdkconfig.secure`.

**Burning the eFuse key is permanent.** Do it on the spare board first. Burn the key **before** the first boot of the secure build: if the block is empty, the firmware burns a random key of its own and the pre-built image below can no longer be read.

```
cd firmware/esp32-c3
# 0. BLOCK_KEY0 must be empty (KEY_PURPOSE_0 = USER, all zeros)
espefuse.py --chip esp32c3 -p <PORT> summary

# 1. HMAC key + encrypted NVS image from provision/door.csv
python $IDF_PATH/components/nvs_flash/nvs_partition_generator/nvs_partition_gen.py encrypt \
    provision/door.csv door_nvs_enc.bin 0x6000 --keygen \
    --key_protect_hmac --kp_hmac_keygen --kp_hmac_keyfile hmac_key.bin --outdir provision
#    -> provision/door_nvs_enc.bin, provision/keys/hmac_key.bin (git-ignored)

# 2. Burn the HMAC key (asks you to type BURN; permanent)
espefuse.py --chip esp32c3 -p <PORT> burn_key BLOCK_KEY0 provision/keys/hmac_key.bin HMAC_UP

# 3. Secure build in its own folder (the normal build and sdkconfig are untouched)
idf.py -B build_secure -D SDKCONFIG=build_secure/sdkconfig \
    -D SDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.secure" set-target esp32c3 build
#    bench test without a revocation sync: put CONFIG_DOOR_DEV_ALLOW_UNSYNCED=y in sdkconfig.devtest
#    and use SDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.secure;sdkconfig.devtest"

# 4. Flash, write the encrypted NVS image, clear the old (plaintext) log partition
idf.py -B build_secure -p <PORT> flash
esptool.py --chip esp32c3 -p <PORT> write_flash 0x9000 provision/door_nvs_enc.bin
esptool.py --chip esp32c3 -p <PORT> erase_region 0x210000 0x40000
```

Expected boot log: `NVS Encryption - Registering HMAC-based scheme`, `NVS partition "nvs" is encrypted`, the door provisioned and the access log ready.

Check that the key is no longer readable from flash (prints `False` when encrypted):

```
esptool.py --chip esp32c3 -p <PORT> read_flash 0x9000 0x6000 /tmp/nvs_dump.bin
python3 -c "import csv; d=open('/tmp/nvs_dump.bin','rb').read(); r={x['key']: x['value'] for x in csv.DictReader(open('provision/door.csv'))}; print('door key visible:', bytes.fromhex(r['door_key']) in d)"
rm /tmp/nvs_dump.bin
```

Keep `provision/keys/hmac_key.bin` off the repository and off shared drives: it is needed to build a new NVS image for this board, and anyone who has it together with a flash dump can read the door key. To provision the board again, repeat steps 1 (with `--kp_hmac_inputkey provision/keys/hmac_key.bin` instead of `--kp_hmac_keygen --kp_hmac_keyfile hmac_key.bin`) and 4.

## Flash encryption (EEE-T13): development mode

`sdkconfig.flashenc` turns on flash encryption in development mode. Tested on the spare board only. On the first boot the bootloader generates an XTS-AES-128 key in eFuse `BLOCK_KEY1` (not readable) and encrypts the bootloader, the partition table and the app. It also burns `DIS_PAD_JTAG` and `DIS_USB_JTAG`. USB serial download stays enabled, so the board can still be flashed. The NVS partitions are not flash-encrypted; they use the NVS encryption above. The bootloader log level is WARN so that the bootloader fits below the partition table (0x8000).

```
idf.py -B build_fe -D SDKCONFIG=build_fe/sdkconfig \
    -D SDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.secure;sdkconfig.flashenc" set-target esp32c3 build
idf.py -B build_fe -p <PORT> flash monitor        # first time only: plaintext, encrypted on first boot
```

**After the first boot, flash this board only with `idf.py -B build_fe -p <PORT> encrypted-app-flash` (app) or `encrypted-flash` (everything).** A plain `idf.py flash` writes plaintext that the board can no longer boot. The NVS image is still written with `esptool.py write_flash 0x9000 ...` as above. Release mode is not used, because it would block re-flashing over USB.

## Secure Boot (EEE-T13): not enabled on this flash layout

Secure Boot v2 (RSA-3072) was built on 2026-12-17 but not enabled on any board. With flash encryption and Secure Boot, the bootloader is 0x89a0 bytes; signing pads it to 0x9000 and appends a 4 KB signature sector, so the signed bootloader needs 0xA000 bytes. The partition table starts at 0x8000, so there are only 32 KB (0x8000) for it. Enabling Secure Boot therefore needs a different flash layout (partition table at 0xA000 or later, NVS moved and resized), which would differ from the layout of the demo board. For the prototype this was not done; Secure Boot stays future work and needs its own partition table and a re-provisioned board. Until then, the signing key must never be added to the repository.

## End-to-end unlock test (Mac as the phone)

`tools/unlock_test.py` scans for the door, reads status and challenge, builds a credential with the **test** door key from `provision/door.csv` (via `tools/make_test_credential.py`), writes the unlock request and prints the door's answer. Test tooling only; never use it with a real door key.

```
python3 -m venv ~/esp/bletest-venv
~/esp/bletest-venv/bin/pip install bleak
cd firmware/esp32-c3
~/esp/bletest-venv/bin/python tools/unlock_test.py               # one unlock
~/esp/bletest-venv/bin/python tools/unlock_test.py --replay      # same request twice
~/esp/bletest-venv/bin/python tools/unlock_test.py --stale       # wait 65 s, then unlock
~/esp/bletest-venv/bin/python tools/unlock_test.py --pretty      # valid JSON with whitespace
~/esp/bletest-venv/bin/python tools/unlock_test.py --bad-version # "version": 10
```

Disconnect any phone (nRF Connect) first; the door accepts one connection.

## Results on hardware

### 2026-11-29: BLE transport

| Phone / app | Negotiated MTU | Prepared write | Response notify |
|---|---|---|---|
| iPhone, nRF Connect | 256 | 309-byte request received complete | 131 bytes, one notification, rc=0 |

The MTU of 256 is the NimBLE preferred MTU on the device side. To be repeated with the team's mobile app.

### 2026-12-03: unlock flow (relay only, no solenoid, test key, MacBook at ~0.5 m)

| Test | Expected | Door log | Relay |
|---|---|---|---|
| Valid credential | granted | `ce_verify reason=0`, `granted/null` | ON 3000 ms, then OFF on its own |
| Same request sent again | denied / replayed_request | `reason=7`, `denied/replayed_request` | stayed OFF for the 2nd request |
| Challenge older than 60 s | denied / expired_credential | `reason=4`, `denied/expired_credential` | not switched |
| Malformed request (36 B, from nRF Connect) | error / invalid_payload | `error/invalid_payload` | not switched |

- Request received -> result notified: about 10-20 ms on the door (10 ms log resolution). Door-side time only, not phone end-to-end latency.
- The client disconnected before the 3 s pulse ended; the relay still turned off on schedule.
- RSSI at ~0.5 m: -37 to -40 dBm.
- Access log: 3 records written, kept across reboot (`boot_id=4 stored=3 next_seq=4 dropped=0`).

### 2026-12-05: lock driver and boot safety

With the NPN driver above, the relay stays released while idle and is on for 3 s per granted unlock. Boot safety (relay must not switch): USB power-up, RST short press, RST held 5 s, BOOT+RST download mode, and flashing: all passed.

### 2026-12-06: solenoid lock

12 V cabinet solenoid lock on the relay contacts, 12 V 1 A adapter (12.3-12.4 V measured unloaded), 1N4007 across the solenoid, board on USB.

| Test | Result |
|---|---|
| Adapter on, relay idle | lock did not move |
| Valid credential (x2) | bolt retracted for 3 s, then locked again |
| ESP32 reset while the solenoid fires | none |
| ESP32 USB unplugged with 12 V on | stayed locked |
| ESP32 boot (USB plugged back in) | stayed locked |
| RST pressed | stayed locked |
| 12 V adapter unplugged | stayed locked |
| Solenoid current while open | about 0.9 A |

Not yet tested: real door key / NVS encryption (EEE-T13), phone app end-to-end latency, RSSI calibration, Wi-Fi sync.
