# Test results against the success criteria

This page maps every success criterion in the Capstone I report (Section 7.2, Tables 9 and 10) to the
evidence in this repository. It links to the detailed results rather than repeating them. Update the row and
the date when a result changes.

Last updated: 2026-12-15

Status: ✅ met for the scope stated · ⚠️ partly tested or not met · ⏳ not tested yet

Unless a row says otherwise, hardware results come from one ESP32-C3 bench board with a test key and a 12 V
solenoid, and ML results come from synthetic data. None of them is a measurement on an installed door.

## Quantitative criteria (Table 9)

| Criterion | Target | Result | Status | Evidence |
|---|---|---|---|---|
| End-to-end latency | < 2000 ms, BLE discovery to unlock signal | Door log of 3 granted runs (iPhone 13, 6 Dec): Unlock pressed → lock open 500, 400 and 1030 ms; connection → `granted` about 1.07–1.71 s without the tester's pause; the door's own share is 20–30 ms. Server share: a credential request takes 6.2 ms on average (p99 191 ms with 50 concurrent clients). The iOS connection set-up before the door logs the connection was not timed, so this is only partly verified | ⚠️ | [door device results](door-device-test-results.md), [bench unlock results](../apps/mobile/bench-unlock-test-results.md), [stress test results](stress-test-results.md) |
| Server availability | ≥ 99.9 % uptime | Met during testing. 6 Dec: backend `/health` and CE `/healthz` checked every 5 s, 347 of 347 ok per service over 28.9 min on the team laptop, and 180 of 180 over 15 min in a cloud test environment. 8 Dec: checked every 5 min for 2 h, all ok. `/health` does not check the database | ✅ | [stress test results](stress-test-results.md#health-monitoring) |
| Offline record preservation | No records lost across 20 disconnect/reconnect cycles, ≥ 10 events each, ≥ 5 power cuts | Met on the door simulator (also with lost acks). On the board, records were kept across reboot, firmware update and unplugging (T-E10). Reconnect cycles on hardware need firmware Wi-Fi sync | ⚠️ | [door device results](door-device-test-results.md), [CE test plan](architecture/ce-test-plan.md) (`test_sync.py`); backend reconnection test: SW-T41 (#111); hardware: CE-T22 |
| Replay resistance | 0 successful entries over ≥ 50 replays | Simulator: 0 of 50. Board: 7 of 7 replayed or stale requests refused (5 replays, 2 expired challenges), relay never switched; the 50-case set not run on the board | ⚠️ | [CE test plan](architecture/ce-test-plan.md), [door device results](door-device-test-results.md) |
| Budget | ≤ $500 | Met: door hardware about 1,830 TRY (about $36) | ✅ | [door device results](door-device-test-results.md) |
| Proximity enforcement | ≥ 95 % accepted at the intended distance, ≥ 95 % rejected at 2× | Phone: no threshold meets both; best −54 dBm (96 % accepted at 0.5 m, 88 % rejected at 1 m). The firmware threshold is −100 dBm, so not enforced (OQ-9) | ⚠️ | [door measurements](architecture/ce-door-measurements.md) |
| Risk-scoring throughput | 10,000 records in < 30 s | About 0.4 s | ✅ | [CE test plan](architecture/ce-test-plan.md) (`ce_analytics.evaluate`) |
| Anomaly detection quality | ≥ 85 % detection, ≤ 10 % false positives | About 90 % / 5 % on synthetic data; not yet on real-format logs | ✅ | [analytics README](../services/analytics-assistant/README.md), [CE test plan](architecture/ce-test-plan.md) |

## Qualitative criteria (Table 10)

| Criterion | Result | Status | Evidence |
|---|---|---|---|
| Platform compatibility (iOS) | Development build on an iPhone 13: sign-in, access history, settings, door discovery and bench unlocks. The iOS simulator could not be used (the available Mac and Xcode are too old for React Native iOS builds) | ✅ | [access history results](../apps/mobile/access-history-test-results.md), [bench unlock results](../apps/mobile/bench-unlock-test-results.md) |
| Access policy enforcement | Decisions and reason codes tested in the CE service and end to end; on the bench, a user without permission was denied and the relay did not switch | ✅ | [CE test plan](architecture/ce-test-plan.md), [mobile README](../apps/mobile/README.md) |
| Offline operational reliability | The door verifies credentials without the backend and stores records in flash. Uploading them after reconnecting needs firmware Wi-Fi sync | ⚠️ | [firmware README](../firmware/esp32-c3/README.md), [CE test plan](architecture/ce-test-plan.md) |
| Key revocation and management | The backend refuses credentials for revoked users; signed revocation lists work on the simulator. Revocation reaching the door over Wi-Fi is not implemented | ⚠️ | [CE test plan](architecture/ce-test-plan.md), [issue #75](https://github.com/zeynep-m/BLE-Smart-Access/issues/75) |
| Security assistant accuracy | Permission-checked functions; every numeric answer is grounding-checked; tests for unsupported questions | ✅ | [CE test plan](architecture/ce-test-plan.md) |
| Software architecture and standards | Contracts in `contracts/`, ADRs, required reviews, CI for backend, CE services and firmware host tests. 220 of 220 backend tests passed on 6 Dec (105 unit, 115 integration and end-to-end); API stress test with 3,000 requests at up to 50 concurrent clients and 0 % errors (SW-T43). The mobile app and dashboard tests have no CI and run locally | ✅ | [stress test results](stress-test-results.md), [contracts](../contracts/README.md), [ADRs](decisions/README.md), `.github/workflows/` |
| BLE connection stability | About 10 connections from the app on an iPhone 13 on 6 Dec, all successful; MTU 256, 243-byte request received complete; with nRF Connect a 309-byte long write was received complete. No long-run or multi-phone test | ⚠️ | [bench unlock results](../apps/mobile/bench-unlock-test-results.md), [door device results](door-device-test-results.md) |
| Driver circuit reliability | 11 of 12 door tests passed. Boot safety (T-E07: power-up, reset, flashing) and fail-secure (T-E08: locked without power and on reset) passed; no controller reset while the solenoid fires (T-E09); lock current about 0.9 A, within the relay's 10 A and the adapter's 1 A. The original GPIO-driven relay design failed (T-E11) and was replaced by the NPN driver. Durability (many cycles, heating) not tested | ⚠️ | [door device results](door-device-test-results.md), [firmware README](../firmware/esp32-c3/README.md) |
| Environmental compliance (IP65, 0–50 °C) | The ESP32-C3 module is rated −40 to +85 °C, which covers 0–50 °C. Ratings of the relay, solenoid and power adapter, and the IP65 enclosure, are not documented | ⚠️ | ESP32-C3 datasheet; [hardware/enclosure](../hardware/enclosure/README.md) (empty) |
| On-device resource fit | `ce_verify` takes 322.8 µs on average on the board (n = 20, target < 50 ms); about 150 KB heap free with BLE running; 4 MB flash with a 2 MB app partition and a 256 KB access-log partition. The app's actual flash use was not recorded | ⚠️ | [door device results](door-device-test-results.md), [door measurements](architecture/ce-door-measurements.md) |

## Biggest open items

1. **Firmware Wi-Fi sync.** It blocks offline record upload and revocation on the door (CE-T13, CE-T20, CE-T22).
2. **Phone-side latency, 20 runs** with the SW-T42 timing line, and the iOS connection time.
3. **Proximity threshold.** Choose the intended distance and enforce a threshold (OQ-9).
4. **Hardware documentation.** IP65 enclosure, temperature ratings of the other components, RAM and flash use.
