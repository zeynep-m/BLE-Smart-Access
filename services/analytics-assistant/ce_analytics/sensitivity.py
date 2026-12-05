"""How robust is the risk model? (ML task 18, follow-up)

    python -m ce_analytics.sensitivity                    # all analyses, about 3 minutes
    python -m ce_analytics.sensitivity --out sensitivity.json

Same set-up as `evaluate.py` part 2: held-out seeds 100-109, 28 days each, the model learns from
days 1-21 and scores days 22-28, which hold 2 slow campaigns of each kind plus the quick anomalies.
Each analysis changes one thing and keeps the rest. Models are compared at the SAME false-positive
rate (the risk threshold that flags 5 % of the normal test events), so a variant that only raises more
alarms does not look better than one that ranks attacks higher:

1. contamination   the share of events the forest treats as unusual (the alarm budget)
2. days to notice  on which day of a campaign its first event is flagged
3. training days   how much history the model learns from (7, 14 or 21 days)
4. no RSSI         the door sends no signal strength
5. ablation        one feature group, or the training-window history, taken away
"""
from __future__ import annotations

import argparse
import json
import time
from functools import lru_cache

import numpy as np
import pandas as pd

from .features import FEATURES
from .generate_logs import SLOW_KINDS, generate
from .model import RiskModel

SEEDS = tuple(range(100, 110))
MATCHED_FP = 0.05
DAYS, TRAIN_DAYS = 28, 21

GROUPS = {
    "weekly repetition (off_habit_7d, multi_door_7d)": ["off_habit_7d", "multi_door_7d"],
    "multi-day denials (denials_7d, denied_doors_7d)": ["denials_7d", "denied_doors_7d"],
    "revoked identity (is_revoked)": ["is_revoked"],
    "usual-hours band (hours_outside_habit)": ["hours_outside_habit"],
    "two doors in 10 min (doors_10min)": ["doors_10min"],
    "signal strength (rssi)": ["rssi"],
}


@lru_cache(maxsize=None)
def _seed_data(seed: int) -> tuple[pd.DataFrame, pd.DataFrame, pd.Timestamp]:
    logs = generate(days=DAYS, seed=seed, slow=10, slow_start_day=TRAIN_DAYS)
    t = pd.to_datetime(logs["time"], utc=True)
    split = t.min().normalize() + pd.Timedelta(days=TRAIN_DAYS)
    return logs[t < split].reset_index(drop=True), logs[t >= split].reset_index(drop=True), split


def run_case(contamination: float = 0.05, features: tuple[str, ...] = tuple(FEATURES), train_days: int = TRAIN_DAYS,
             drop_rssi: bool = False, use_history: bool = True, seeds=SEEDS) -> dict:
    parts = []
    for seed in seeds:
        train, test, split = _seed_data(seed)
        t = pd.to_datetime(train["time"], utc=True)
        train = train[t >= split - pd.Timedelta(days=train_days)]
        if drop_rssi:
            train, test = train.assign(rssi=np.nan), test.assign(rssi=np.nan)
        m = RiskModel(contamination=contamination, features=features).fit(train)
        s = m.score(test, history=None if use_history else test.iloc[:0])
        s = s.join(test[["label", "anomaly_type", "campaign", "time"]])
        s["campaign"] = np.where(s["campaign"] != "", f"{seed}:" + s["campaign"], "")
        parts.append(s)
    s = pd.concat(parts, ignore_index=True)
    neg, pos = s[s.label == 0], s[s.label == 1]
    slow = pos[pos.anomaly_type.isin(SLOW_KINDS)]
    quick = pos[~pos.anomaly_type.isin(SLOW_KINDS)]
    camp = slow.groupby(["anomaly_type", "campaign"]).flagged.any()
    thr = float(np.quantile(neg.risk, 1 - MATCHED_FP))      # same alarm budget for every variant
    camp_m = slow.groupby(["anomaly_type", "campaign"]).risk.max() > thr
    return {"campaigns_at_matched_fp": round(float(camp_m.mean()), 4),
            "quick_at_matched_fp": round(float((quick.risk > thr).mean()), 4),
            "by_kind_at_matched_fp": {k: round(float(v), 3) for k, v in camp_m.groupby("anomaly_type").mean().items()},
            "false_positives": round(float(neg.flagged.mean()), 4),
            "campaigns_noticed": round(float(camp.mean()), 4),
            "slow_events_flagged": round(float(slow.flagged.mean()), 4),
            "quick_anomalies_flagged": round(float(quick.flagged.mean()), 4),
            "by_kind": {k: round(float(v), 3) for k, v in camp.groupby("anomaly_type").mean().items()},
            "_scored": s}


def days_to_notice(scored: pd.DataFrame) -> dict:
    """Share of campaigns noticed by the end of their 1st, 2nd, ... working day of activity."""
    slow = scored[scored.anomaly_type.isin(SLOW_KINDS)].copy()
    slow["day"] = pd.to_datetime(slow["time"], utc=True).dt.tz_convert("Europe/Istanbul").dt.normalize()
    out = {}
    for kind, g in slow.groupby("anomaly_type"):
        firsts = []
        for _, c in g.groupby("campaign"):
            days = sorted(c["day"].unique())
            hit = c[c.flagged]["day"]
            firsts.append(days.index(hit.min()) + 1 if len(hit) else None)
        out[kind] = {d: round(sum(1 for f in firsts if f and f <= d) / len(firsts), 3) for d in range(1, 6)}
    allf = pd.DataFrame(out).T
    out["all kinds"] = {d: round(float(allf[d].mean()), 3) for d in range(1, 6)}
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", help="write all results as JSON")
    a = ap.parse_args()
    t0 = time.perf_counter()
    res: dict = {}
    pct = "{:.1%}".format

    base = run_case()
    print(f"baseline (iforest, contamination 0.05, 21 training days): campaigns {pct(base['campaigns_noticed'])}, "
          f"quick anomalies {pct(base['quick_anomalies_flagged'])}, false positives {pct(base['false_positives'])}")

    print("\n1. contamination (alarm budget)")
    print(f"   {'value':>6} {'campaigns':>10} {'quick':>7} {'false pos.':>11}")
    res["contamination"] = {}
    for c in (0.01, 0.02, 0.03, 0.05, 0.08, 0.10):
        r = base if c == 0.05 else run_case(contamination=c)
        res["contamination"][c] = {k: v for k, v in r.items() if k != "_scored"}
        print(f"   {c:>6.2f} {pct(r['campaigns_noticed']):>10} {pct(r['quick_anomalies_flagged']):>7} "
              f"{pct(r['false_positives']):>11}")

    print("\n2. days to notice: share of campaigns flagged by the end of day N of the attack")
    d = res["days_to_notice"] = days_to_notice(base["_scored"])
    print("   " + f"{'kind':<16}" + "".join(f"{'day ' + str(i):>8}" for i in range(1, 6)))
    for kind, v in d.items():
        print("   " + f"{kind:<16}" + "".join(f"{pct(v[i]):>8}" for i in range(1, 6)))

    print("\n3. training days")
    res["training_days"] = {}
    for n in (7, 14, 21):
        r = base if n == 21 else run_case(train_days=n)
        res["training_days"][n] = {k: v for k, v in r.items() if k != "_scored"}
        print(f"   {n:>2} days: campaigns {pct(r['campaigns_at_matched_fp'])}, quick {pct(r['quick_at_matched_fp'])}"
              f"   (at 5% false positives)")

    print("\n4. no RSSI from the door")
    r = run_case(drop_rssi=True)
    res["no_rssi"] = {k: v for k, v in r.items() if k != "_scored"}
    print(f"   campaigns {pct(r['campaigns_at_matched_fp'])} vs {pct(base['campaigns_at_matched_fp'])} with RSSI, "
          f"quick {pct(r['quick_at_matched_fp'])} vs {pct(base['quick_at_matched_fp'])}   (at 5% false positives)")

    print(f"\n5. ablation at 5% false positives; with everything: campaigns {pct(base['campaigns_at_matched_fp'])}, "
          f"quick {pct(base['quick_at_matched_fp'])}")
    res["ablation"] = {}
    cases = {name: dict(features=tuple(f for f in FEATURES if f not in cols)) for name, cols in GROUPS.items()}
    cases["history of the training window"] = dict(use_history=False)
    for name, kw in cases.items():
        r = run_case(**kw)
        res["ablation"][name] = {k: v for k, v in r.items() if k != "_scored"}
        dc = (r["campaigns_at_matched_fp"] - base["campaigns_at_matched_fp"]) * 100
        dq = (r["quick_at_matched_fp"] - base["quick_at_matched_fp"]) * 100
        print(f"   without {name:<50} campaigns {pct(r['campaigns_at_matched_fp']):>6} ({dc:+.0f})  "
              f"quick {pct(r['quick_at_matched_fp']):>6} ({dq:+.0f})")

    res["baseline"] = {k: v for k, v in base.items() if k != "_scored"}
    print(f"\n{time.perf_counter() - t0:.0f} s")
    if a.out:
        with open(a.out, "w", encoding="utf-8") as fh:
            json.dump(res, fh, indent=1, default=str)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
