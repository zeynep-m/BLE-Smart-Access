# Slow and stealthy attack scenarios (CE ML task 18)

Status: implemented in `services/analytics-assistant` (synthetic data). Re-check on real logs in task 17.

## Why

The first evaluation reached 100 % detection because every synthetic attack was a burst or an obvious off-hours entry. Real attackers who know a system is monitored spread their attempts out: one try a day, at ordinary hours, on working days. Each event then looks normal on its own; only the repetition gives it away. These scenarios measure whether the risk model notices such campaigns.

## Realism rule: no user before the signature is checked

The door (`services/security/ce_security/sim/door.py`) only records a `user_id` once the credential's signature has verified. Records refused with `BAD_FORMAT`, `TOO_FAR`, `WRONG_DOOR`, `STALE_CHALLENGE` or `BAD_SIGNATURE` have no user; `REVOKED`, `REPLAYED`, `RATE_LIMITED` and `OK` have one. The generator now follows this rule for every event, including the honest `TOO_FAR` mistakes. The model groups user-less events by door (`door:<door_id>`), so a forgery campaign at one door is still seen as one pattern. Before this change those events had empty (NaN) habit features and invisible multi-day counts.

## Scenarios

Every campaign lasts 4-5 working days, has at most two events a day, and uses the attacker's usual hours unless stated.

| Kind | What happens | Signal it leaves |
|---|---|---|
| `slow_probe` | An insider asks once a day for a door outside their permissions, rotating through those doors (`NO_PERMISSION`). | Denials, at more than one door, over the week. |
| `account_sharing` | One identity is used by two people: two doors 3-8 minutes apart, every day, both granted. | Two doors within minutes, repeatedly. |
| `revoked_retry` | A revoked user asks for a credential once a day (`USER_REVOKED`). | A revoked identity, repeated denials. |
| `slow_forgery` | Forged or replayed-challenge credentials at one door, 1-2 a day, at random daytime hours (`BAD_SIGNATURE`, `STALE_CHALLENGE`, no user id). | Security denials at one door over several days. |
| `time_drift` | A user's entries creep about 40 minutes later each day, starting one hour after their usual last entry (the evening becomes the night). | Entries outside the user's usual hours on several days. |

Code: `ce_analytics/generate_logs.py` (`slow_campaigns`). Generate a data set with `python -m ce_analytics.generate_logs --days 28 --slow-campaigns 10`. Each attack event has `label = 1`, `anomaly_type` = kind and a `campaign` id.

## Model changes (`iforest-2`)

| Change | Why |
|---|---|
| Entity = user, or door when the user is unknown | Unverified door events get real features instead of empty ones. |
| Habits learned from the training window plus the batch (`RiskModel.history`, 30 days) | A batch of a few days is judged against weeks of behaviour; a slow attack cannot become its own baseline. |
| `hours_outside_habit`: hours outside the entity's 5th-95th percentile band | Unlike the distance to the median, a normal late shift is not penalised. |
| `is_revoked`, `doors_10min`, `denials_7d`, `denied_doors_7d` | Revoked identities, sharing, and multi-day denial patterns. |
| `off_habit_7d`, `multi_door_7d`: how often a weak signal repeats in the surrounding week | The core idea: one late entry is nothing, four in a week is a pattern. |

The score is still advisory only.

## Results

`python -m ce_analytics.evaluate`, part 2: ten seeds of 28 days; the model trains on days 1-21 and scores days 22-28, which contain 2 campaigns of each kind per seed (20 per kind). The features were designed on seeds 1-5; the numbers below come from seeds 100-109, which were not used while designing. "Noticed" = at least one event of the campaign flagged, which is what an administrator needs to look at the user or door.

| Campaigns noticed | `iforest-1` | `iforest-2` |
|---|---|---|
| `slow_probe` | 100 % | 100 % |
| `slow_forgery` | 100 % | 100 % |
| `revoked_retry` | 70 % | 95 % |
| `time_drift` | 5 % | 60 % |
| `account_sharing` | 5 % | 50 % |
| **all campaigns** | **56 %** | **81 %** |
| false positives (normal events flagged) | 3.3 % | 3.3 % |

The report targets (part 1: detection ≥ 85 %, false positives ≤ 10 %, 10,000 records < 30 s) still pass.

How the result depends on the alarm budget, the training period and each feature, compared at equal false-positive rates: [ce-ml-sensitivity](ce-ml-sensitivity.md).

## Limitations

- Synthetic: these are attacks we thought of, so the numbers are optimistic until task 17 repeats them on logs that went through the real door and backend.
- `account_sharing` and `time_drift` remain the hardest: half of the sharing campaigns and 40 % of the drift campaigns go unnoticed, and their first days are rarely flagged. Detection grows with the length of the campaign.
- ~~The risk value is normalised per scored batch.~~ Fixed in `iforest-3` (ML task 16): the scale is set at training time, so small batches score the same; the `flagged` decision measured here is unchanged.
