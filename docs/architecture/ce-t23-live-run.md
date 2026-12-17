# CE-T23: risk scoring on live backend logs (6 Dec 2026)

Run by Y. M. Şimşek (SE), documented by C. Kutluk (CE). Raw data: [measurements/ce-t23-attempts.csv](measurements/ce-t23-attempts.csv), one row per attempt with log id, reason, score, label and top factors.

## Setup

- `main` at 591be6d (#94). Real backend (`services/backend`), real CE security service (`services/security`, credential v1, dev mode), and CE's `DoorSimulator` as the door. PostgreSQL 18 (`docker compose` `db`) with all migrations.
- Baseline history is synthetic: `scripts/seed_backend_db.py --days 21` (4,187 events, 95 users, 6 doors).
- On top of it, a scenario script created two doors (Server Room, Lab) and five users through the API, then ran 56 normal unlocks and 27 deliberate attacks through the real flow: the phone side asks `POST /access/credentials`, the door checks the credential, and the door syncs its signed log batch to the backend.
- `score_job` (iforest-3, the image from PR #90) then scored the whole 30-day window and wrote `risk_scores`.

**Not covered.** No real phone and no ESP32 door, so the BLE hop is not in any number below. The assistant part of CE-T23 was not run. The scenario and labelling scripts were run by SE and are not in this repository.

## Attacks

Every attack was refused by the expected check (backend policy or door), and every refusal reached the live database as a log row.

| Attack | What was done | Refused with | Log ids | Score (label) |
|---|---|---|---|---|
| A1 replay | used credential written again at the same door, 3× | `REPLAYED` (door) | evt-2334fc9e…, evt-0a230faf…, evt-212905d3… | 0.859 anomalous |
| A2 revoked user | permission deleted, door synced, old credential used; then 2 new requests | `REVOKED` (door); `NO_PERMISSION` (backend) | evt-450d5cc8…; dec-51, dec-52 | 0.681–0.693 suspicious |
| A3 no permission | user without a grant asks 6× | `NO_PERMISSION` | dec-53 … dec-58 | 0.817–0.825 anomalous |
| A4 forged credential | signed with a guessed key, 5× | `BAD_SIGNATURE` | 5 evt ids (CSV) | 0.696–0.731 suspicious |
| A5 other door | valid Lab credential written at Server Room | `WRONG_DOOR` | evt-b806a9fb… | 0.731 suspicious |
| A6 old capture | challenge no longer in the door's ring | `STALE_CHALLENGE` | evt-310c4b5e… | 0.731 suspicious |
| A7 relay from afar | valid credential, door measures −95 dBm | `TOO_FAR` | evt-4febea7e… | 0.690 suspicious |
| A8 outside schedule | grant only for a window 12 h away, 3× | `OUTSIDE_SCHEDULE` | dec-61 … dec-63 | 0.597–0.648 suspicious |
| A9 credential flood | 4 more requests within 60 s | `OUTSTANDING_CREDENTIAL` | dec-65 … dec-68 | 0.835–0.836 anomalous |

Count normal and attack attempts with the `kind` column (`legit` / `attack`). The `label` column also names the two normal unlocks that belong to an attack setup ("A1 replay (original use)", "A5 (credential then used at its own door)"), so it shows only 54 rows called `normal`.

## Risk scores

- 4,272 attempts scored, 214 flagged (192 suspicious, 22 anomalous).
- **Attacks: 27 of 27 flagged** (13 anomalous, 14 suspicious), all in the top 3.6 % of scores; replay, no-permission and flood in the top 0.3 %. Their top factors are the expected ones: "security-related denial reason", "policy denial", "many denials within 10 minutes", "revoked identity tried to enter", "unusual signal strength".
- **The 56 normal unlocks of the same session were flagged too** (median 0.724; 48 suspicious, 8 anomalous). The scenario ran 83 attempts in about one minute, which looks nothing like the 21-day baseline, so the model reacts to the burst ("burst of events within 2 minutes", "two doors within minutes"), not only to the attacks. Inside the session, attacks rank above normal unlocks only moderately (ROC AUC 0.69).

**Reading.** The run shows that refusals for security and policy reasons reach the database with their log ids and are flagged. It gives no false-positive rate, because the normal traffic was not at a realistic pace. A fair precision number needs a rerun with the normal unlocks spread over about 30 minutes and the attacks in one short window.

## Server-side latency (CE-T24)

| Step | n | Median ms | p95 ms | Max ms |
|---|---|---|---|---|
| `POST /access/credentials` (backend + CE policy + signing) | 74 | 12.5 | 19.4 | 23.9 |
| Door verify (`DoorSimulator.present`, Python) | 70 | 1.9 | 4.0 | 8.5 |
| Request + verify | 55 | 14.9 | 23.8 | 26.3 |
| Door sync (revocation list + log upload) | 66 | 18.8 | 25.7 | 55.6 |

Well under the 500 ms CE budget. Tap-to-granted on a phone (BLE scan, connect, GATT read/write) is not measured; see [ce-latency-profile](ce-latency-profile.md) for the board timings. The credential median here (12.5 ms) is higher than in the latency profile (5.8 ms) because this run used real JWT, the full scenario and the Python door in the same process; both are right for their setups.

## Reproduce

Backend with a fresh database, an admin user and a `ce-risk` secret; CE service with `CE_DEV_MODE=1 uvicorn ce_security.api.app:app --port 8100`; then the scenario, `score_job`, an export of `access_events`, `access_decisions` and `risk_scores`, and the labelling step. The backend allows 30 revocation-list requests per door per minute, so the scenario waits and retries on HTTP 429.
