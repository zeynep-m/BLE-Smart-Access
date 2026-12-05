# Risk model: sensitivity analysis (ML task 18, follow-up)

Status: synthetic data, `iforest-3`. Reproduce with `python -m ce_analytics.sensitivity` (about 2.5 minutes). Re-check on real-format logs in ML task 17.

## Set-up

Same as part 2 of `python -m ce_analytics.evaluate` and [ce-slow-attack-scenarios](ce-slow-attack-scenarios.md): ten seeds (100-109) of 28 synthetic days; the model learns from days 1-21 and scores days 22-28, which hold 2 slow campaigns of each kind per seed (100 campaigns) and the quick anomalies. Each analysis changes one thing and keeps the rest.

Variants are compared **at the same false-positive rate**: the risk threshold that flags 5 % of the normal test events. Comparing them at the same `contamination` instead is misleading, because a change can make the model raise more alarms without ranking attacks any higher; we first read such a change as a gain.

## 1. Alarm budget (`contamination`)

The share of events the forest treats as unusual. It moves the flag threshold, not the ranking.

| contamination | campaigns noticed | quick anomalies flagged | normal events flagged |
|---|---|---|---|
| 0.01 | 7 % | 48 % | 0.0 % |
| 0.02 | 29 % | 85 % | 0.5 % |
| 0.03 | 58 % | 94 % | 1.4 % |
| **0.05 (used)** | **81 %** | **98 %** | **3.3 %** |
| 0.08 | 98 % | 100 % | 7.7 % |
| 0.10 | 100 % | 100 % | 10.9 % |

This is the main lever. At 0.08 nearly every campaign is noticed and the false-positive rate (7.7 %) is still under the report's 10 % target, at about twice the alerts: with roughly 200 access events a day, 3.3 % is about 7 alerts a day to review and 7.7 % about 15. The right value depends on how many alerts the administrators can look at; it is a team decision, not a modelling one.

## 2. Days to notice

Share of campaigns with at least one flagged event by the end of day N of the attack (contamination 0.05).

| kind | day 1 | day 2 | day 3 | day 4 | day 5 |
|---|---|---|---|---|---|
| slow_probe | 100 % | 100 % | 100 % | 100 % | 100 % |
| slow_forgery | 100 % | 100 % | 100 % | 100 % | 100 % |
| revoked_retry | 75 % | 80 % | 95 % | 95 % | 95 % |
| account_sharing | 35 % | 40 % | 50 % | 50 % | 50 % |
| time_drift | 0 % | 10 % | 15 % | 55 % | 60 % |
| **all kinds** | **62 %** | **66 %** | **72 %** | **80 %** | **81 %** |

Denials (probes, forgeries) are noticed on the first day. Attacks made only of granted entries (sharing, drift) need repetition: time drift is almost invisible for three days and noticed from the fourth, as the "outside usual hours on several days" feature builds up.

## 3. Training period

| days of history | campaigns noticed (5 % FP) | quick anomalies (5 % FP) |
|---|---|---|
| 7 | 87 % | 99 % |
| 14 | 92 % | 99 % |
| 21 | 94 % | 99 % |

One week of logs is enough to start; the model keeps improving as it learns more of each person's habits.

## 4. Without RSSI

Campaigns 95 % without signal strength vs 94 % with it (5 % FP): no difference. In the synthetic data RSSI is random noise around the same mean for every event, so this says nothing about real doors, where a relayed or amplified signal may stand out. Keep the feature and check it on real logs (task 17).

## 5. Ablation: what each part contributes (5 % FP)

With everything: campaigns 94 %, quick anomalies 99 %.

| taken away | campaigns | change |
|---|---|---|
| weekly repetition (`off_habit_7d`, `multi_door_7d`) | 79 % | −15 |
| two doors in 10 minutes (`doors_10min`) | 81 % | −13 |
| usual-hours band (`hours_outside_habit`) | 84 % | −10 |
| the training window as context (`RiskModel.history`) | 84 % | −10 |
| revoked identity (`is_revoked`) | 94 % | 0 |
| signal strength (`rssi`) | 94 % | 0 |
| multi-day denials (`denials_7d`, `denied_doors_7d`) | 98 % | +4 |

Every addition of `iforest-2` aimed at granted-entry attacks pays off. `is_revoked` and the multi-day denial counts add nothing here, because in this data every denial-based campaign is already caught by its first denial; the denial counts even cost a little. They stay for now: real logs, where honest denials are more varied, will tell (task 17).

## Tried and not adopted

- **Honest "too far" retries.** About 70 % of the honest `TOO_FAR` denials (someone held the phone too far, stepped closer and got in) are flagged, and they make up two thirds of the false positives. Showing such a retried denial to the model as an ordinary attempt flagged more campaigns at the default contamination, but at matched false-positive rates it was no better (campaigns 76/85/91/96 % vs 74/80/91/96 % at 2/3/5/8 % FP, fresh seeds 200-209): it mostly raised more alarms. A feature saying "denied, then let in" made things worse, because Isolation Forest treats any rare value as unusual, harmless ones included. These false positives are better handled where alerts are shown (for example, hide a `TOO_FAR` followed by an entry at the same door), once real logs show how common they are.
