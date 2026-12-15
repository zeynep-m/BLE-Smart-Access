# Door device test results

Bench tests of the ESP32-C3 door device, 3–6 December 2026, by the EEE sub-team (Selin Kızıldağ, Samet
Şensoy). Compiled from their test report of 15 December 2026. All results are from one bench board in an
indoor room, line of sight, not an installed door.

RSSI-against-distance measurements are in [door measurements](architecture/ce-door-measurements.md) and are
not repeated here. The phone unlock log excerpt is in
[bench unlock results](../apps/mobile/bench-unlock-test-results.md).

## Summary

- **Functional tests:** 11 of 12 passed. T-E11 is the original relay design (driven directly from the GPIO);
  it failed and was replaced by the NPN driver stage that passed T-E07.
- **Security on the board:** 7 of 7 replayed or stale requests refused (5 replays, 2 challenges older than
  60 s). The relay was never switched for a refused request.
- **Door-side verification:** `ce_verify` mean 322.8 µs (n = 20), well below the 50 ms target.
- **Request to relay:** 10–30 ms on the door; relay pulse 3000–3010 ms (configured 3000 ms).
- **Phone unlocks:** 3 of 3 granted from the team's iOS app with backend-issued credentials. From pressing
  Unlock (as seen by the door) to the lock opening: 500, 400 and 1030 ms.
- **Not tested on the board:** Wi-Fi synchronisation, the 50-case replay set, a power cut during a flash
  write, BLE discovery-to-lock latency, security provisioning (EEE-T13).

## Test set-up

| Item | Configuration |
|---|---|
| Controller | ESP32-C3 Super Mini, 4 MB flash, custom partition table with a 256 KB access-log partition; ESP-IDF v5.5.3, NimBLE, mbedTLS |
| Lock driver | HW-307 relay module (low-level triggered) driven from GPIO10 through 1 kΩ and a 2N2222A NPN transistor, 10 kΩ base pull-down; normally open contact; 1N4007 flyback diode across the solenoid |
| Lock and supply | 12 V cabinet solenoid (about 0.9 A), fail-secure; 12 V / 1 A adapter for the lock only; controller and relay module powered over USB. No fuse |
| Firmware builds | `5c65d21` (3 Dec, timing log) · `1358467` (T-E01 to T-E11) · `26f99d5` + uncommitted instrumentation patch (`ce_verify` timing, RSSI) · `f79d009` (phone tests, PR #87) · `66bfcae` (retest, PR #89) |
| Build option | Test build `CONFIG_DOOR_DEV_ALLOW_UNSYNCED=y` (unlocks allowed before the first revocation-list sync) unless stated otherwise; set only in the local `sdkconfig` |
| Clients | MacBook running `tools/unlock_test.py` (acts as the phone); iPhone 13 with the team's iOS app and backend-issued credentials; iPhone with nRF Connect for the BLE link and RSSI series |
| Door key | Test key for T-E01 to T-E11; door key derived by the backend (`door_ble_id = 1`) for the phone tests and the retest |

## Functional tests (T-E01 to T-E12)

| ID | Test | Expected | Actual result | Status |
|---|---|---|---|---|
| T-E01 | Valid credential | Granted, lock opens 3 s | Granted; relay on 3000 ms; solenoid retracted 3 s, then locked | Pass |
| T-E02 | Same request sent twice | 2nd: `replayed_request` | Granted, then denied / `replayed_request`; lock opened once | Pass |
| T-E03 | Challenge older than 60 s | `expired_credential` | Denied / `expired_credential` (client waited 65 s) | Pass |
| T-E04 | Malformed request (`"version": 10`) | `invalid_payload` | Error / `invalid_payload` (244-byte request) | Pass |
| T-E05 | Valid JSON with whitespace | Accepted | Granted (268-byte request) | Pass |
| T-E06 | Default build, never synced | Refused | Reason 9 (offline not allowed), denied / `not_authorized`, relay off; attempt logged | Pass |
| T-E07 | Driver boot safety: power-up, RST, RST held, BOOT+RST, flashing | Relay stays off | Relay stayed off in all five cases | Pass |
| T-E08 | Fail-secure: controller unplugged, boot, RST, 12 V removed | Lock stays locked | Stayed locked in all four cases | Pass |
| T-E09 | Controller reset while the solenoid fires | No reset | No reset observed (2 unlocks) | Pass |
| T-E10 | Access-log persistence: reboot, firmware update, unplugging the board | Records kept, sequence continues | Records kept and sequence continued in all three cases (e.g. stored = 15, next_seq = 16 after a power cycle) | Pass |
| T-E11 | Relay driven directly from the GPIO (original design) | Relay off when idle | Relay on while idle and clicked on reset | **Fail** |
| T-E12 | Unlock from the team's iOS app with a backend-issued credential (6 Dec, `f79d009`) | Granted, relay on | Granted 3 of 3 (log seq 7, 9, 10); door 20–30 ms from request to answer | Pass |

A power cut during a flash write was tested only in the host test with simulated flash, not on the board.

### Relay module finding behind T-E11 (4 Dec)

The HW-307 module (relay JQC-3F-05VDC-C, powered from 5 V) is low-level triggered:

| IN input | Relay |
|---|---|
| 0 V (GND) | energised |
| 3.3 V | energised |
| floating | released |

A 3.3 V GPIO cannot release it. Wired directly to GPIO10, the relay was energised the whole time the firmware
ran and clicked on RST and BOOT+RST; with a solenoid this would have meant an open door while running and on
every reset. Fix: GPIO10 → 1 kΩ → 2N2222A base, 10 kΩ base to GND, emitter to GND, collector to relay IN
(firmware unchanged).

### Driver boot safety with the NPN stage (T-E07, 5 Dec)

The relay must stay released with no click. All five steps passed: USB unplugged 5 s and plugged in; RST
short press; RST held 5 s; BOOT + RST (download mode) 5 s, then RST; flashing with `idf.py flash`. The idle
relay was released, and an unlock command switched it on for 3 s and then released it.

### Solenoid lock tests (T-E01, T-E08, T-E09, 6 Dec, firmware `1358467`)

| Test | Result |
|---|---|
| Adapter plugged in, relay idle | Solenoid did not move; nothing warm |
| Valid credential (×2) | Granted; relay on 3000 ms; bolt retracted, then extended after 3 s (log seq 28, 29) |
| ESP32 reset while the solenoid fires (T-E09) | None (no boot lines between the two unlocks) |
| Fail-secure a: ESP32 USB unplugged, 12 V on | Stayed locked |
| Fail-secure b: USB plugged back in (boot) | Stayed locked, relay off |
| Fail-secure c: RST pressed | Stayed locked, relay off |
| Fail-secure d: 12 V adapter unplugged | Stayed locked |
| Solenoid current while open (multimeter in series with the adapter return) | About 0.9 A |

Adapter: 12 V DC 1 A, centre positive, 12.3–12.4 V unloaded. Wiring: adapter + → relay COM; relay NO →
solenoid +; solenoid − → adapter −; 1N4007 across the solenoid (cathode to +). The 12 V side has no common
ground with the ESP32. The lock is power-to-open (fail-secure). On the breadboard the transistor legs touched
once and energised the relay; the driver is to be soldered on perfboard.

## Board tests after each firmware change

| Date / build | Tests | Result |
|---|---|---|
| 3 Dec, early build | Valid credential; same request again; challenge older than 60 s; malformed 36-byte request from nRF Connect | Granted (relay 3000 ms) · denied / `replayed_request` · denied / `expired_credential` · error / `invalid_payload`; relay switched only for the grant. Request to result about 10–20 ms. A client that disconnected before the 3 s pulse ended did not stop the relay turning off on schedule |
| 3 Dec, partition change (`5c65d21`) | Flash size; provisioning after the new partition table; unlock regression; access log | 4 MB confirmed; provisioning survived; granted; 3 records kept after reboot (stored = 3, next_seq = 4, dropped = 0) |
| 6 Dec, #72 review fixes (`1358467`) | T-E01 to T-E06 | All as expected. Access log kept across the firmware update and counted every attempt (stored 17 → 25 after 8 requests). Order on a grant: log written, relay on, then the BLE answer |
| 6 Dec, `f79d009` (PR #87) | Provisioning and log kept after flashing; valid request; replay | Records kept; granted, relay on 3000 ms; replay denied / `replayed_request` without relay activation; request to relay about 10 ms |
| 6 Dec, `66bfcae` (PR #89) | Retest, below | As expected |

### Retest of the firmware in main (`66bfcae`, PR #89, 6 Dec)

Mac test client with the backend-derived key.

| Log seq | Request | Door result | `ce_verify` reason / RSSI |
|---|---|---|---|
| 11 | Valid request | granted; relay on 3000 ms | 0 (OK) / −44 dBm |
| 12 | Valid request | granted; relay on 3000 ms | 0 (OK) / −44 dBm |
| 13 | Same request sent again | denied / `replayed_request`; relay not switched | rejected as a reused request ID |
| 14 | Request built from a challenge older than 60 s | denied / `expired_credential`; relay not switched | 4 (STALE) / −45 dBm |

Overlapping unlock pulses were also handled correctly on this build.

### Early bring-up and host tests

- CE host test of `ce_verify` run on the ESP32-C3: 83 of 83 checks passed (PR #15).
- Isolated on-device benchmark: HMAC-SHA256 over 48 bytes 86 µs; `ce_verify` 144 µs; about 150 KB heap free
  with BLE running.
- Host tests (no board): request parser, 27 cases, also under ASan/UBSan. Access log with simulated NVS and
  power cuts: sequence never reused, torn record never read back, oldest record dropped when full.

## Replay and expired-challenge attempts on the board

All 7 replayed or stale requests sent to the hardware were refused.

| Period | Firmware | Log seq | Attempt | Door result |
|---|---|---|---|---|
| 3–5 Dec | first bring-up build | 3 | replayed request | denied, REPLAYED (7) |
| 3–5 Dec | `aff1dcc-dirty` | 20 | same request sent twice | denied, REPLAYED (7) |
| 3–5 Dec | earlier test build | 22 | same request sent twice | denied, REPLAYED (7) |
| 3–5 Dec | earlier test build | 25 | challenge older than 60 s | denied, STALE (4) |
| 6 Dec (backend-derived key) | `f79d009` | 6 | same request sent twice | denied, REPLAYED (7) |
| 6 Dec (backend-derived key) | `66bfcae` | 13 | same request sent twice | denied, REPLAYED (7) |
| 6 Dec (backend-derived key) | `66bfcae` | 14 | challenge older than 60 s | denied, STALE (4) |

Log sequence numbers restart at 1 after re-provisioning on 6 Dec. The 50-case replay set (CE-T21) has run only
against the door simulator, not on the board.

## Timing

### Door-side verification (`ce_verify`)

Measured with `esp_timer` inside the unlock handler (firmware `26f99d5` + instrumentation patch, 160 MHz, log
seq 72–91, client at 0.3 m). All 20 requests were granted.

| n | Mean | Median | Std. dev. | Range | Target | Result |
|---|---|---|---|---|---|---|
| 20 | 322.8 µs | 322 µs | 2.0 µs | 322–331 µs (first call 331 µs) | < 50 ms | Met |

### Request to relay (Mac test client, 3 Dec, build `5c65d21`)

Eleven consecutive valid requests (log seq 5–15, 10 ms log resolution), all granted:

| Log seq | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| RSSI (dBm) | −34 | −31 | −32 | −38 | −37 | −39 | −55 | −46 | −37 | −36 | −37 |
| Request → relay ON (ms) | 30 | 20 | 30 | 30 | 30 | 30 | 30 | 20 | 30 | 20 | 20 |
| Relay ON → OFF (ms) | 3000 | 3010 | 3000 | 3000 | 3000 | 3000 | 3000 | 3010 | 3000 | 3010 | 3010 |

In this early build the relay was switched after the result was sent; from build `1358467` on, the log record
is written and the relay switched before the result is sent.

### Unlock from the iPhone app (6 Dec, `f79d009`)

The phone was already connected when Unlock was pressed. Times come from the door's serial log (10 ms
resolution) and cover the door side only.

| Log seq | RSSI (dBm) | Unlock pressed → relay ON (ms) | Subscribe → request (ms) | Request → relay ON (ms) | Request → result (ms) | Subscribe → grant (ms) |
|---|---|---|---|---|---|---|
| 7 | −62 | 500 | 480 | 20 | 30 | 510 |
| 9 | −69 | 400 | 390 | 10 | 20 | 410 |
| 10 | −58 | 1030 | 1020 | 10 | 30 | 1050 |

- Pressing Unlock to unlocking: 500, 400 and 1030 ms (mean about 640 ms). The app's first step after Unlock
  is pressed is to subscribe to the result characteristic, so the door logs that moment.
- "Subscribe → request" is spent in the app, mainly on the credential request to the backend; the door's own
  share is 20–30 ms.
- Connection to "ready" took 660 ms in all three runs. Adding it gives a door-side estimate of about
  1.07–1.71 s without the tester's pause, below the 2 s target. This leaves out the iOS connection set-up
  before the door logs the connection and the notification reaching the phone, so the < 2 s criterion
  (BLE discovery to lock actuation) is only partly verified.
- Further attempts within 60 s were refused by the backend (one credential per user and door per 60 s).
- The 12 V solenoid was connected in some phone runs and disconnected in others; the lock state of each logged
  run was not recorded separately.

### BLE link (EEE-T10)

With nRF Connect on an iPhone: ATT MTU 256 negotiated and a 309-byte long write received complete. In the
phone tests above, the 243-byte unlock request was also received complete with MTU 256.

## Door-related success criteria

| Criterion | Target | Achieved | Met? |
|---|---|---|---|
| Device-side verification | < 50 ms | 322.8 µs mean (n = 20) | Yes |
| End-to-end latency | < 2000 ms, BLE discovery to lock actuation | Subscribe → grant 510 / 410 / 1050 ms; door share 20–30 ms; discovery and connection not included | Partial |
| Replay resistance | 0 successful entries over ≥ 50 replays | Board: 0 of 7 (5 replays, 2 expired); simulator: 0 of 50 | Partial |
| Offline record preservation | No records lost over 20 disconnect/reconnect cycles | Board: records kept across reboot, firmware update and unplugging (T-E10); sync cycles not possible without the Wi-Fi client | Partial |
| Proximity | ≥ 95 % accepted / ≥ 95 % rejected at 2× | Phone: best −54 dBm gives 96 % / 88 %; not enforced | Partial |
| Lock current | Within relay and supply ratings | About 0.9 A; relay contacts 10 A; adapter 1 A | Yes |
| Fail-secure behaviour | Locked without power and on reset | T-E07 and T-E08 passed | Yes |
| Hardware budget | ≤ $500 (project) | Door hardware about 1,830 TRY (about $36) | Yes |

## Not tested on the hardware

- Door Wi-Fi synchronisation (signed revocation list, log upload, 20 reconnect cycles; EEE-T11 / CE-T22).
- The 50-case replay set on the board (CE-T21).
- A power cut during a flash write (host test with simulated flash only).
- BLE discovery-to-lock latency, a longer series of unlocks, other phone models, phone in pocket or bag.
- RSSI threshold enforcement and an accept/reject test at an installed door.
- Durability (many open/close cycles, thermal behaviour of the solenoid and the 1 A adapter) and a hardware
  limit on relay energisation independent of the firmware (EEE-T14, OQ-12).
- Security provisioning: NVS encryption with the eFuse HMAC key, Flash Encryption, Secure Boot (EEE-T13).
- Failure paths that cannot be forced on the board: an RSSI read failure and a relay-timer failure (covered
  only by code review and host tests).
- The driver soldered on perfboard and mounted on the base.
