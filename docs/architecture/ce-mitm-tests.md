# CE man-in-the-middle tests (CE-T21)

The report's CE-T21 asks for end-to-end security testing against replay attacks, man-in-the-middle (MitM) and revoked tokens. Replay and revocation were already covered in `services/security/tests/test_door.py` and `test_sync.py`. This page covers MitM.

**Attacker model.** The attacker sits on one of the door's two links and can read, change, delay, drop, redirect or re-send any message. It does not have a door key (the per-door key derived from the CE master key).

| Link | What travels | Protected by |
|---|---|---|
| BLE, phone → door | 104-byte credential | HMAC-SHA256 with the door key over bytes 0–71, door id, rotating challenge (≤ 60 s), single use, RSSI |
| Wi-Fi, door ↔ backend | revocation list (down), log batches (up), ack (down) | list and batches: labelled HMAC with the door key; list also bound to a fresh door nonce. **Ack: nothing** (see below) |

Tests: `services/security/tests/test_mitm.py` (16 tests, simulator only: no real backend or hardware needed).

## Results

| Attack | Result | Test |
|---|---|---|
| Change any single byte of a credential (all 104 positions, 2 bit patterns: 208 cases) | 0 entries; no attacker-written user id reaches the log | `test_changing_any_single_byte...` |
| Swap in another user's id | `BAD_SIGNATURE` | `test_swapping_in_another_user_id...` |
| Combine one credential's body with another's tag | `BAD_SIGNATURE` | `test_combining_the_body...` |
| Shorten or lengthen the credential | `BAD_FORMAT` | `test_shortened_or_lengthened...` |
| Hold the credential back and send it after 60 s | `STALE_CHALLENGE` | `test_holding_a_credential_back...` |
| Redirect the credential to another door | `WRONG_DOOR` | `test_redirecting_a_credential...` |
| Show the phone a fake challenge | that attempt fails (`STALE_CHALLENGE`), the next honest one works: denial of service only, never entry | `test_a_fake_challenge...` |
| Copy the credential and race the phone | at most one entry per credential, all later copies `REPLAYED` | `test_a_captured_credential...` |
| Empty the revocation list on the way (un-revoke everyone) | rejected (`BAD_TAG`); the door stays offline-flagged | `test_emptying_the_revocation_list...` |
| Replay an old revocation list to make an offline door look synced | rejected (`STALE_RESPONSE`); the door stays offline-flagged | `test_replaying_an_old_revocation_list...` |
| Change a log record on the way (denied → granted) | backend check rejects the batch (`BAD_TAG`) | `test_changing_a_log_record...` |
| Re-send a captured log batch | duplicates only, nothing new is stored | `test_re_sending_a_captured_log_batch...` |
| **Drop a log upload and send a fake ack** | **the door deletes records nobody stored (known gap)** | `test_a_forged_ack...` (`xfail`, strict) |

## Known limits

1. **Forged ack (open question OQ-13).** The backend answers a log upload with `{"ack_up_to": n, ...}` and the door then deletes records up to `n` from flash. The ack is not signed, so an attacker on the door's Wi-Fi can drop the upload and answer "stored", and those records are lost. This weakens the "no access records lost" criterion (Section 7.2) against an active attacker; it does not let anyone in. Possible fixes, to agree between CE and SW: the CE service signs the ack with the door key, bound to the batch (for example `ack = HMAC(door_key, "ce-logack/v2\n" + batch hash + n)`), and the door ignores an unsigned ack or one larger than the highest sequence it sent; or HTTPS with a pinned server certificate on the door. The test is marked `xfail(strict=True)`: once fixed it passes, and CI asks for the marker to be removed.
2. **Unchanged relay near the door.** A relay that passes the bytes on unchanged, from a device next to the door, within the 60 s window, cannot be told apart from the phone by the credential checks. Only the RSSI threshold and the 60 s window bound it. The threshold is a placeholder (−70 dBm, OQ-9) until it is calibrated on the assembled door (CE-T12); stronger defences (distance bounding, a UWB check) are outside the report's scope. Test: `test_known_limit_an_unchanged_relay...`.
3. **Simulator only.** The door checks here mirror the ESP32-C3 logic. Repeat the BLE part on hardware in CE-T21 once the firmware exists.

## Run

```sh
cd services/security
python -m pytest tests/test_mitm.py -v
```
