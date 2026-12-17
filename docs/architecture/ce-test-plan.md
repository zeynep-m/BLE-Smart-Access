# CE test plan: report targets mapped to tests

| Target (report Section 7.2 / CE WBS) | Where it is tested | Status |
|---|---|---|
| **Authentication** | | |
| Replay resistance: 0 successful entries over ≥ 50 replays (in window, after expiry, after rotation, other door) | `services/security/tests/test_door.py::test_replay_suite_zero_successful_replays_in_50_cases` | ✅ simulator · board: 7 of 7 replayed or stale requests refused (5 replays, 2 challenges older than 60 s, [results](ce-door-measurements.md)); the 50-case set not yet run on the board (CE-T21) |
| Every door check rejects with its own reason | `test_door.py`, `firmware/esp32-c3/host_test` (61 steps + fetch tag + signed ack; C agrees with Python step by step) | ✅ |
| Man-in-the-middle on BLE and on the door's Wi-Fi: changed, spliced, delayed, redirected, copied credentials; tampered or replayed revocation lists and log batches | `services/security/tests/test_mitm.py`, [results](ce-mitm-tests.md) | ✅ simulator (incl. forged and replayed log-upload acks, OQ-13 fixed) · unchanged relay near the door bounded only by RSSI and 60 s · repeat on hardware (CE-T21) |
| Door-side verification < 50 ms (crypto timing on the ESP32-C3) | `esp_timer` around `ce_verify()` on the board, 20 unlocks, [results](ce-door-measurements.md) | ✅ mean 322.8 µs (322–331 µs) at 160 MHz |
| Proximity: ≥ 95 % accepted at the intended distance, ≥ 95 % rejected at 2× | threshold logic tested; door-side RSSI measured at 0.5/1/2/3 m with a laptop client and with a phone, [results](ce-door-measurements.md) | ⚠️ phone, 3-sample mean: no threshold meets both targets; best −54 dBm (96 % accepted at 0.5 m, 88 % rejected at 1 m); not enforced yet (OQ-9) |
| **Policy** | | |
| Decision and reason code for every request | `services/security/tests/test_policy.py` | ✅ |
| 60 s credential, door-bound | `test_policy.py`, `test_door.py::test_freshness_window...` | ✅ |
| One outstanding credential per user | `test_policy.py`, `tests/integration/.../test_access_flow.py` | ✅ (OQ-1) |
| CE latency < 500 ms | service and door timings collected per CE step, [results](ce-latency-profile.md) | ✅ about 3 ms per unlock (service p95 2.7 ms + door 0.32 ms); whole credential request p99 191 ms at 50 concurrent clients |
| **Offline / sync** | | |
| No access records lost across 20 disconnect/reconnect cycles, ≥ 10 events each, ≥ 5 power cuts | `services/security/tests/test_sync.py::test_reconciliation...` (also lost acks) | ✅ simulator · repeat on hardware (CE-T22) |
| Revocation reaches the door, survives reboot, rejects rollback | `test_sync.py`, `test_access_flow.py` | ✅ |
| Hybrid policy: offline events flagged, `disabled` doors refuse when offline | `test_door.py`, `test_access_flow.py` | ✅ |
| **Risk & assistant** | | |
| Detection ≥ 85 %, false positives ≤ 10 % | `python -m ce_analytics.evaluate` (part 1) | ✅ about 90 % / 5 % on synthetic data with subtle anomalies · repeat on real logs (ML task 17) |
| Slow and stealthy campaigns noticed (ML task 18) | `python -m ce_analytics.evaluate` (part 2), `tests/test_slow_attacks.py`, [scenarios](ce-slow-attack-scenarios.md) | ⚠️ 81 % of campaigns at 3.3 % false positives; account sharing 50 %, time drift 60 % |
| 10,000 records scored < 30 s | `python -m ce_analytics.evaluate` | ✅ (~0.4 s) |
| No unsupported or fabricated answers | `services/analytics-assistant/tests` | ✅ |
| Sensitivity: alarm budget, days to notice, training period, ablation (ML task 18) | `python -m ce_analytics.sensitivity`, [results](ce-ml-sensitivity.md) | ✅ synthetic · repeat on real logs |
| Scores written to the backend (ML task 16) | `tests/test_score_job.py` (fake backend: token, paging, batches, rejected ids, retries); `services/backend/src/risk/power-cut.e2e.ce.test.js` (real backend, CE service and score_job, backend CI); [manual run](ce-score-job-backend-run.md) | ✅ against the real backend (6 Dec: 4,187 scores stored, 0 rejected) · runs every 15 min as the `score-job` service in `docker-compose.yml` (`--profile analytics`, PR #90) |
| Model on exported, real-format logs (ML task 17) | `python -m ce_analytics.real_logs <export>`, `tests/test_real_logs.py` | ⚠️ live backend + DoorSimulator, [results](ce-t23-live-run.md): 27 of 27 attacks flagged, refused by the right check and logged; the normal unlocks of the same one-minute burst were flagged too, so no false-positive rate yet (rerun with normal traffic at a realistic pace) · real phone and door not included |

## Run everything (from the repository root)

```sh
pip install -r services/security/requirements-dev.txt -r services/analytics-assistant/requirements.txt
python -m pytest services/security/tests                 # 119 unit tests (incl. 17 MitM, credential ID mapping)
python -m pytest services/analytics-assistant/tests      # 95 tests
python -m pytest tests/integration/ce_access_flow        # 13 end-to-end tests (incl. validation against contracts/api/openapi.yaml)
python services/security/tools/gen_test_vectors.py && make -C firmware/esp32-c3/host_test
python tests/integration/ce_access_flow/demo.py
python tests/integration/ce_access_flow/trace.py 5
cd services/analytics-assistant && python -m ce_analytics.evaluate
```
