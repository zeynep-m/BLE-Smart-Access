# Door measurements on the ESP32-C3 (CE-T12, OQ-9)

Measured by EEE (Selin) on 3–6 December 2026. Raw values: [laptop series](measurements/door-2026-12-06.csv), [phone series](measurements/rssi-phone-2026-12-06.csv), [replay and stale attempts](measurements/hw-replay-stale-attempts.csv).

**Set-up.** Firmware 26f99d5 with a temporary timing/log-dump patch (not committed), test build (`DOOR_DEV_ALLOW_UNSYNCED`). Client: a MacBook running `tools/unlock_test.py`, not a phone. Relay connected, solenoid not powered. Indoor room, line of sight. Each record was matched to its distance by the access-log sequence number.

## ce_verify execution time

`esp_timer_get_time()` around the `ce_verify()` call (HMAC-SHA256 verification and all door checks), ESP32-C3 at 160 MHz, 20 unlocks at 0.3 m, all granted.

| n | min | max | mean | median | std dev |
|---|---|---|---|---|---|
| 20 | 322 µs | 331 µs | 322.8 µs | 322 µs | 2.0 µs |

The first call took 331 µs, the other 19 took 322–323 µs. Against the < 50 ms target this is negligible, also next to BLE connection set-up and the 3 s unlock window.

## Door-side RSSI against distance

10 unlocks per point; 1 m was measured twice. Values in dBm. Every attempt was granted because the threshold in this build is −100 dBm (not enforced).

| Distance | n | min | max | mean | median | std dev |
|---|---|---|---|---|---|---|
| 0.5 m | 10 | −43 | −42 | −42.4 | −42 | 0.5 |
| 1 m (first run) | 10 | −74 | −55 | −63.0 | −61 | 6.0 |
| 1 m (repeat) | 10 | −68 | −58 | −62.0 | −62 | 2.6 |
| 2 m | 10 | −75 | −59 | −65.0 | −64.5 | 4.4 |
| 3 m | 10 | −78 | −65 | −69.8 | −70 | 3.5 |

Not in the table: the 0.3 m series of the timing run (mean −44.9 dBm; board powered from the Mac, so not comparable with the other rows, where the board was on a USB charger) and one accidental series at about 0.5 cm (mean −23.8 dBm). Both are in the CSV.

## Door-side RSSI with a phone

An iPhone kept a connection open with nRF Connect (no unlock request), and a temporary, uncommitted firmware patch logged the door-side RSSI once per second for about 30 s at each distance: one phone, one room, one hand position, 106 samples.

| Distance | n | min | max | mean | std dev |
|---|---|---|---|---|---|
| 0.5 m | 28 | −65 | −45 | −50.0 | 4.5 |
| 1 m | 26 | −78 | −48 | −58.7 | 5.5 |
| 2 m | 26 | −64 | −52 | −57.5 | 3.3 |
| 3 m | 26 | −75 | −58 | −63.5 | 5.1 |

Single samples jump by up to 15 dB, so a decision is taken on the mean of the last 3 samples. Target: ≥ 95 % accepted at 0.5 m and ≥ 95 % rejected at 1 m.

| Threshold (3-sample mean) | Accepted at 0.5 m | Rejected at 1 m |
|---|---|---|
| −53 dBm | 85 % | 96 % |
| −54 dBm (proposed) | 96 % | 88 % |
| −55 dBm | 100 % | 83 % |

No threshold meets both targets: the means at 0.5 m and 1 m are only 8–9 dB apart. 2 m read slightly stronger than 1 m (multipath, body and orientation).

## Replayed and stale requests on the board

7 of 7 refused, with the Mac test client ([CSV](measurements/hw-replay-stale-attempts.csv)):

| Period | Firmware | Log seq | Attempt | Door result |
|---|---|---|---|---|
| 3–5 Dec (log erased at re-provisioning on 6 Dec, dumped to the terminal before) | bring-up and test builds | 3, 20, 22 | replay | denied, REPLAYED |
| 3–5 Dec | test build | 25 | challenge older than 60 s | denied, STALE |
| 6 Dec (backend-derived key) | f79d009, 66bfcae | 6, 13 | same request sent twice | denied, REPLAYED |
| 6 Dec | 66bfcae | 14 | challenge older than 60 s | denied, STALE |

Log sequence numbers restart at 1 after re-provisioning, so the period column tells the two logs apart. The 50-case replay set has so far run only on the door simulator (CE-T21). The door's Wi-Fi client is not merged yet, so the 20 sync cycles (CE-T22) have not run on the board; on the board, the access log survived reboot, firmware update and power removal (T-E10).

## What it means for the proximity check

- RSSI drops clearly from 0.5 m (about −42 dBm) to 1 m (about −62 dBm).
- Between 1, 2 and 3 m the means differ by only 2–8 dB, while the spread at one distance is 2.6–6.0 dB (19 dB range in the first 1 m run). RSSI can tell "at the door" from "a metre or more away", but not 1 m from 3 m in this set-up.
- With a phone, no threshold meets both targets; −54 dBm on a 3-sample mean is the best compromise (96 % / 88 %). RSSI is therefore a coarse proximity filter, not a security control: security comes from the HMAC credential, the rotating challenge and the replay check.
- The firmware keeps −100 dBm (not enforced). Enforcing −54 dBm with a 3-sample mean, and rechecking at the installed door with more phones, is future work (OQ-9).
- The relay of an unchanged credential next to the door (see [MitM tests](ce-mitm-tests.md)) therefore stays bounded mainly by the 60 s window.
