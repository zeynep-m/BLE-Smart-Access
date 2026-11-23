"""Isolation Forest risk scoring.

The score is advisory: it is shown to administrators and never consulted by
the policy engine or the door.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd
from sklearn.ensemble import IsolationForest
from sklearn.preprocessing import StandardScaler

from .features import FEATURES, build_features


MODEL_VERSION = "iforest-2"           # 2: door-level identity, habits from history, multi-day features
HISTORY_DAYS = 30                       # training events kept as context for scoring later batches
SUSPICIOUS, ANOMALOUS = 0.5, 0.8       # risk thresholds for the contract's label enum
FACTOR_TEXT = {
    "hour_sin": "unusual time of day", "hour_cos": "unusual time of day", "is_weekend": "weekend activity",
    "is_denied": "access was denied", "is_security_reason": "security-related denial reason",
    "is_policy_reason": "policy denial", "door_familiarity": "door rarely used by this user",
    "hour_deviation": "far from the user's usual hour", "denials_10min": "many denials within 10 minutes",
    "events_2min": "burst of events within 2 minutes", "doors_2min": "several doors within 2 minutes",
    "log_gap_s": "unusual gap since previous event", "rssi": "unusual signal strength",
    "is_revoked": "revoked identity tried to enter", "hours_outside_habit": "outside the user's usual hours",
    "doors_10min": "several doors within 10 minutes", "denials_7d": "repeated denials over several days",
    "denied_doors_7d": "denied at several doors over several days",
    "off_habit_7d": "outside usual hours on several days", "multi_door_7d": "two doors within minutes, repeatedly",
}


def label_for(risk: float) -> str:
    return "anomalous" if risk >= ANOMALOUS else "suspicious" if risk >= SUSPICIOUS else "normal"


@dataclass
class RiskModel:
    contamination: float = 0.05     # expected share of unusual events; a prior, not tuned on labels
    n_estimators: int = 300
    seed: int = 42

    def fit(self, logs: pd.DataFrame) -> "RiskModel":
        x = build_features(logs)[FEATURES].to_numpy()
        t = pd.to_datetime(logs["time"], utc=True)
        self.history = logs[t >= t.max() - pd.Timedelta(days=HISTORY_DAYS)].copy()
        self.scaler = StandardScaler().fit(x)
        self.forest = IsolationForest(n_estimators=self.n_estimators, contamination=self.contamination,
                                      random_state=self.seed).fit(self.scaler.transform(x))
        return self

    def score(self, logs: pd.DataFrame, history: pd.DataFrame | None = None) -> pd.DataFrame:
        """Returns one row per event: risk in [0, 1] (higher = more unusual) and a flag.
        `history` (default: the training window) is context for habits and multi-day patterns."""
        f = build_features(logs, self.history if history is None else history)
        z = self.scaler.transform(f[FEATURES].to_numpy())
        raw = -self.forest.score_samples(z)                 # higher = more anomalous
        flagged = self.forest.predict(z) == -1
        lo, hi = np.percentile(raw, [1, 99])
        risk = np.clip((raw - lo) / max(hi - lo, 1e-9), 0, 1)
        absz = np.abs(z)
        order = np.argsort(-absz, axis=1)[:, :3]
        factors = []
        for i in range(len(z)):
            names = []
            for j in order[i]:
                text = FACTOR_TEXT[FEATURES[j]]
                if absz[i, j] >= 1.5 and text not in names:
                    names.append(text)
            factors.append(names)
        return pd.DataFrame({"event_id": logs.loc[f.index, "event_id"].to_numpy(),
                             "risk": risk.round(3), "flagged": flagged,
                             "risk_label": [label_for(r) for r in risk], "top_factors": factors}, index=f.index)
