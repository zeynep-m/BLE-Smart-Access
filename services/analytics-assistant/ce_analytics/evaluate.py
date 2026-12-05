"""Measure the risk model against the targets in the test plan.

    python -m ce_analytics.evaluate

Part 1 (report targets): trains on the first 10 days of synthetic logs,
evaluates on the last 4, and times scoring of 10,000 records (feature
preparation included).

Part 2 (slow and stealthy attacks, CE ML task 18): ten seeds of 28 days; the
model trains on days 1-21 and scores days 22-28, into which 10 multi-day
campaigns per seed are injected (2 of each kind, 20 per kind in total). The
features were designed on other seeds (1-5), so these seeds are a held-out check. Reported per kind: the share
of attack events flagged, and the share of campaigns with at least one flagged
event (what an administrator needs to notice the attack). False positives are
measured on the normal events of the same test windows.

Synthetic anomalies are anomalies we thought of, so treat these numbers as
optimistic until the model is re-checked on real logs.
"""
from __future__ import annotations

import time

import pandas as pd

from .generate_logs import SLOW_KINDS, generate
from .model import RiskModel

TARGET_DETECTION = 0.85
TARGET_FPR = 0.10
TARGET_SECONDS = 30.0
# Features were designed while looking at seeds 1-5; the reported numbers use seeds never looked at.
SLOW_SEEDS = tuple(range(100, 110))


def evaluate_slow(seeds=SLOW_SEEDS, days: int = 28, train_days: int = 21, campaigns: int = 10,
                  make_model=RiskModel) -> dict:
    """Detection of slow campaigns and of quick anomalies in the same test windows."""
    parts = []
    for seed in seeds:
        logs = generate(days=days, seed=seed, slow=campaigns, slow_start_day=train_days)
        t = pd.to_datetime(logs["time"], utc=True)
        split = t.min().normalize() + pd.Timedelta(days=train_days)
        train, test = logs[t < split].reset_index(drop=True), logs[t >= split].reset_index(drop=True)
        scored = make_model().fit(train).score(test).join(test[["label", "anomaly_type", "campaign"]])
        scored["campaign"] = str(seed) + ":" + scored["campaign"].where(scored["campaign"] != "", "")
        parts.append(scored)
    s = pd.concat(parts, ignore_index=True)
    neg, pos = s[s.label == 0], s[s.label == 1]
    slow = pos[pos.anomaly_type.isin(SLOW_KINDS)]
    events = pos.groupby("anomaly_type").flagged.agg(["mean", "count"])
    camp = slow.groupby(["anomaly_type", "campaign"]).flagged.any().groupby("anomaly_type").agg(["mean", "count"])
    return {"fpr": neg.flagged.mean(), "normal_events": len(neg),
            "slow_event_detection": slow.flagged.mean(), "slow_campaign_detection": camp["mean"].mul(camp["count"]).sum()
            / camp["count"].sum(), "events_by_kind": events, "campaigns_by_kind": camp}


def main() -> int:
    logs = generate(days=14, seed=7)
    t = pd.to_datetime(logs["time"], utc=True)
    split = t.min() + pd.Timedelta(days=10)
    train, test = logs[t < split].reset_index(drop=True), logs[t >= split].reset_index(drop=True)

    model = RiskModel().fit(train)
    scored = model.score(test).join(test[["label", "anomaly_type"]])

    pos, neg = scored[scored.label == 1], scored[scored.label == 0]
    detection = pos.flagged.mean()
    fpr = neg.flagged.mean()

    big = generate(days=90, seed=11)
    big = big.head(10_000) if len(big) >= 10_000 else big
    t0 = time.perf_counter()
    model.score(big)
    secs = time.perf_counter() - t0

    def verdict(ok: bool) -> str:
        return "PASS" if ok else "FAIL"

    print(f"train {len(train)} events, test {len(test)} events ({len(pos)} labelled anomalous)\n")
    print(f"detection rate   {detection:6.1%}   target >= {TARGET_DETECTION:.0%}   {verdict(detection >= TARGET_DETECTION)}")
    print(f"false positives  {fpr:6.1%}   target <= {TARGET_FPR:.0%}   {verdict(fpr <= TARGET_FPR)}")
    print(f"score {len(big):,} records  {secs:5.2f} s   target <  {TARGET_SECONDS:.0f} s   {verdict(secs < TARGET_SECONDS)}\n")
    print("detection by anomaly type:")
    print(pos.groupby("anomaly_type").flagged.agg(["mean", "count"]).rename(columns={"mean": "detected"})
          .to_string(formatters={"detected": "{:.0%}".format}))

    slow = evaluate_slow()
    print(f"\nslow and stealthy attacks ({len(SLOW_SEEDS)} seeds, train 21 days, test 7 days):")
    print(f"false positives on normal events {slow['fpr']:6.1%}   ({slow['normal_events']:,} events)")
    print(f"attack events flagged            {slow['slow_event_detection']:6.1%}")
    print(f"campaigns noticed (>= 1 event)   {slow['slow_campaign_detection']:6.1%}\n")
    table = slow["events_by_kind"].rename(columns={"mean": "events flagged", "count": "events"}).join(
        slow["campaigns_by_kind"].rename(columns={"mean": "campaigns noticed", "count": "campaigns"}))
    print(table.to_string(formatters={"events flagged": "{:.0%}".format, "campaigns noticed": "{:.0%}".format},
                          na_rep="-"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
