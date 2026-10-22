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


@dataclass
class RiskModel:
    contamination: float = 0.05     # expected share of unusual events; a prior, not tuned on labels
    n_estimators: int = 300
    seed: int = 42

    def fit(self, logs: pd.DataFrame) -> "RiskModel":
        x = build_features(logs)[FEATURES].to_numpy()
        self.scaler = StandardScaler().fit(x)
        self.forest = IsolationForest(n_estimators=self.n_estimators, contamination=self.contamination,
                                      random_state=self.seed).fit(self.scaler.transform(x))
        return self

    def score(self, logs: pd.DataFrame) -> pd.DataFrame:
        """Returns one row per event: risk in [0, 1] (higher = more unusual) and a flag."""
        f = build_features(logs)
        z = self.scaler.transform(f[FEATURES].to_numpy())
        raw = -self.forest.score_samples(z)                 # higher = more anomalous
        flagged = self.forest.predict(z) == -1
        lo, hi = np.percentile(raw, [1, 99])
        risk = np.clip((raw - lo) / max(hi - lo, 1e-9), 0, 1)
        return pd.DataFrame({"event_id": logs.loc[f.index, "event_id"].to_numpy(),
                             "risk": risk.round(3), "flagged": flagged}, index=f.index)
