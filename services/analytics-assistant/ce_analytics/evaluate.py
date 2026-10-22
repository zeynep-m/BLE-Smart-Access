"""Measure the risk model against the targets in the test plan.

    python -m ce_analytics.evaluate

Trains on the first 10 days of synthetic logs, evaluates on the last 4, and
times scoring of 10,000 records (feature preparation included). Synthetic
anomalies are anomalies we thought of, so treat these numbers as optimistic
until the model is re-checked on real logs.
"""
from __future__ import annotations

import time

import pandas as pd

from .generate_logs import generate
from .model import RiskModel

TARGET_DETECTION = 0.85
TARGET_FPR = 0.10
TARGET_SECONDS = 30.0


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
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
