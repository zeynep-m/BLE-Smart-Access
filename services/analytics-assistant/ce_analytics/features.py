"""Per-event features for the anomaly model.

Every feature is computed from the access-log columns alone (no labels), so
the same code runs on synthetic data now and on real logs later.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

SECURITY = {"REPLAYED", "BAD_SIGNATURE", "STALE_CHALLENGE", "WRONG_DOOR", "REVOKED"}
POLICY = {"NO_PERMISSION", "OUTSIDE_SCHEDULE", "USER_REVOKED"}

FEATURES = [
    "hour_sin", "hour_cos", "is_weekend", "is_denied", "is_security_reason", "is_policy_reason",
    "door_familiarity", "hour_deviation", "denials_10min", "events_2min", "doors_2min", "log_gap_s", "rssi",
]


def _window_stats(df: pd.DataFrame, half: pd.Timedelta) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Per event, over the same user's events within +/- half of it: event count,
    denial count, distinct doors. Centered windows are fine because scoring is
    a batch job over past logs, not a real-time gate; they let every event of
    a burst look like the burst, not only the last one."""
    n = len(df)
    count, denied, doors = np.zeros(n), np.zeros(n), np.zeros(n)
    pos = {idx: i for i, idx in enumerate(df.index)}
    for _, g in df.groupby("user_id", sort=False):
        t = g["time"].to_numpy(dtype="datetime64[ns]").astype("int64")
        d = (g["event"] == "DENIED").to_numpy(dtype=float)
        door = g["door_id"].to_numpy()
        csum = np.concatenate([[0.0], np.cumsum(d)])
        lo = np.searchsorted(t, t - half.value, side="left")
        hi = np.searchsorted(t, t + half.value, side="right")
        for k, idx in enumerate(g.index):
            i = pos[idx]
            count[i] = hi[k] - lo[k]
            denied[i] = csum[hi[k]] - csum[lo[k]]
            doors[i] = len(set(door[lo[k]:hi[k]]))
    return count, denied, doors


def build_features(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    df["time"] = pd.to_datetime(df["time"], utc=True).dt.tz_convert("Europe/Istanbul")
    df = df.sort_values(["time", "event_id"], kind="stable")

    hour = df["time"].dt.hour + df["time"].dt.minute / 60
    f = pd.DataFrame(index=df.index)
    f["hour_sin"] = np.sin(2 * np.pi * hour / 24)
    f["hour_cos"] = np.cos(2 * np.pi * hour / 24)
    f["is_weekend"] = (df["time"].dt.weekday >= 5).astype(float)
    f["is_denied"] = (df["event"] == "DENIED").astype(float)
    f["is_security_reason"] = df["reason"].isin(SECURITY).astype(float)
    f["is_policy_reason"] = df["reason"].isin(POLICY).astype(float)

    # How usual is this door for this user, and this hour for this user?
    pair = df.groupby(["user_id", "door_id"])["event_id"].transform("count")
    total = df.groupby("user_id")["event_id"].transform("count")
    f["door_familiarity"] = pair / total
    med = hour.groupby(df["user_id"]).transform("median")
    diff = (hour - med).abs()
    f["hour_deviation"] = np.minimum(diff, 24 - diff)

    df = df.sort_values(["user_id", "time", "event_id"], kind="stable")
    _, f.loc[df.index, "denials_10min"], _ = _window_stats(df, pd.Timedelta(minutes=10))
    f.loc[df.index, "events_2min"], _, f.loc[df.index, "doors_2min"] = _window_stats(df, pd.Timedelta(minutes=2))

    gap = df.groupby("user_id")["time"].diff().dt.total_seconds()
    f["log_gap_s"] = np.log1p(gap.fillna(86_400).clip(lower=0))
    f["rssi"] = df["rssi"].fillna(-60.0)
    return f[FEATURES].sort_index()
