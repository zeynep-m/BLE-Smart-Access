# Door measurements on the ESP32-C3 (CE-T12, OQ-9)

Measured by EEE (Selin) on 6 December 2026. Raw values of every trial: [measurements/door-2026-12-06.csv](measurements/door-2026-12-06.csv).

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

## What it means for the proximity check

- RSSI drops clearly from 0.5 m (about −42 dBm) to 1 m (about −62 dBm).
- Between 1, 2 and 3 m the means differ by only 2–8 dB, while the spread at one distance is 2.6–6.0 dB (19 dB range in the first 1 m run). RSSI can tell "at the door" from "a metre or more away", but not 1 m from 3 m in this set-up.
- No threshold is chosen yet (OQ-9). It has to be calibrated with a phone at the installed door position; the laptop's antenna and orientation differ from a phone's. Until then the firmware keeps −100 dBm.
- The relay of an unchanged credential next to the door (see [MitM tests](ce-mitm-tests.md)) therefore stays bounded mainly by the 60 s window.
