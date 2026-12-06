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


MODEL_VERSION = "iforest-3"           # 3: risk calibrated at training time (2: door-level identity, history)
HISTORY_DAYS = 30                       # training events kept as context for scoring later batches
SUSPICIOUS, ANOMALOUS = 0.5, 0.8       # risk thresholds for the contract's label enum
ANOMALOUS_QUANTILE = 0.995             # "anomalous": more unusual than 199 of 200 training events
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


def calibrate(raw: np.ndarray, anchors: tuple[float, float, float]) -> np.ndarray:
    """Raw Isolation Forest scores -> risk in [0, 1], on a scale fixed at training time, so an
    event gets the same risk whether it is scored alone or in a batch of thousands.
    anchors = (training median, the forest's flag threshold, training 99.5th percentile) map to
    0, 0.5 and 0.8: risk >= 0.5 is exactly "flagged", >= 0.8 is rarer than 1 in 200 training events.
    Above the last anchor the 0.5-0.8 slope continues, clipped at 1."""
    med, thr, top = anchors
    lower = (raw - med) / max(thr - med, 1e-9) * SUSPICIOUS
    upper = SUSPICIOUS + (raw - thr) / max(top - thr, 1e-9) * (ANOMALOUS - SUSPICIOUS)
    return np.clip(np.where(raw < thr, lower, upper), 0.0, 1.0)


def check_alarm_share(share: float) -> float:
    """An alarm share (contamination) must be a fraction of events, 0 < share < 0.5."""
    share = float(share)
    if not 0.0 < share < 0.5:
        raise ValueError(f"alarm share must be between 0 and 0.5, got {share}")
    return share


def label_for(risk: float) -> str:
    return "anomalous" if risk >= ANOMALOUS else "suspicious" if risk >= SUSPICIOUS else "normal"


@dataclass
class RiskModel:
    contamination: float = 0.05     # expected share of unusual events; a prior, not tuned on labels
    n_estimators: int = 300
    seed: int = 42
    features: tuple[str, ...] = tuple(FEATURES)   # a subset is used only by the sensitivity analysis

    def fit(self, logs: pd.DataFrame) -> "RiskModel":
        x = build_features(logs)[list(self.features)].to_numpy()
        t = pd.to_datetime(logs["time"], utc=True)
        self.history = logs[t >= t.max() - pd.Timedelta(days=HISTORY_DAYS)].copy()
        self.scaler = StandardScaler().fit(x)
        z = self.scaler.transform(x)
        self.forest = IsolationForest(n_estimators=self.n_estimators, contamination=self.contamination,
                                      random_state=self.seed).fit(z)
        raw = -self.forest.score_samples(z)
        thr = -self.forest.offset_                           # predict() flags raw > thr
        self.anchors = (float(np.median(raw)), float(thr), float(max(np.quantile(raw, ANOMALOUS_QUANTILE), thr + 1e-6)))
        self.training_raw = np.sort(raw)                    # for per-door alarm shares (score(door_alarm_share=...))
        return self

    def anchors_for(self, share: float) -> tuple[float, float, float]:
        """Calibration anchors for another alarm share: its threshold (the training quantile that flags
        `share` of the training events) maps to 0.5, so risk >= 0.5 still means "flagged" at that door."""
        med, _, top = self.anchors
        thr = float(np.quantile(self.training_raw, 1 - check_alarm_share(share)))
        return med, thr, max(top, thr + 1e-6)

    def score(self, logs: pd.DataFrame, history: pd.DataFrame | None = None,
              door_alarm_share: dict[str, float] | None = None) -> pd.DataFrame:
        """Returns one row per event: risk in [0, 1] (higher = more unusual) and a flag.
        `history` (default: the training window) is context for habits and multi-day patterns.
        `door_alarm_share`: door id -> alarm share for doors that should raise more (or fewer) alarms
        than `contamination`, e.g. {"<server-room door id>": 0.08}. At those doors risk is calibrated
        to that share, so risk >= 0.5 still means flagged; other doors are unchanged."""
        f = build_features(logs, self.history if history is None else history)
        z = self.scaler.transform(f[list(self.features)].to_numpy())
        raw = -self.forest.score_samples(z)                 # higher = more anomalous
        flagged = self.forest.predict(z) == -1
        risk = calibrate(raw, self.anchors)
        doors = logs.loc[f.index, "door_id"].astype(str).to_numpy()
        for door, share in (door_alarm_share or {}).items():
            at = doors == str(door)
            if at.any():
                anchors = self.anchors_for(share)
                flagged[at] = raw[at] > anchors[1]
                risk[at] = calibrate(raw[at], anchors)
        absz = np.abs(z)
        order = np.argsort(-absz, axis=1)[:, :3]
        factors = []
        for i in range(len(z)):
            names = []
            for j in order[i]:
                text = FACTOR_TEXT[self.features[j]]
                if absz[i, j] >= 1.5 and text not in names:
                    names.append(text)
            factors.append(names)
        risk = risk.round(3)
        return pd.DataFrame({"event_id": logs.loc[f.index, "event_id"].to_numpy(),
                             "risk": risk, "flagged": flagged,
                             # the label follows the forest's own decision; risk only separates the extremes
                             "risk_label": [("anomalous" if r >= ANOMALOUS else "suspicious") if fl else "normal"
                                            for r, fl in zip(risk, flagged)],
                             "top_factors": factors}, index=f.index)
