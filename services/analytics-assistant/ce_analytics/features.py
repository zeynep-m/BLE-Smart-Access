"""Per-event features for the anomaly model.

Every feature is computed from the access-log columns alone (no labels), so
the same code runs on synthetic data now and on real logs later.

Who did it: the door logs no user when it refused a credential before checking
its signature (BAD_SIGNATURE, STALE_CHALLENGE, ...), so those events are grouped
by door instead ("entity" = user id, or door:<door id> when the user is unknown).

Habits (usual doors, usual hours) are learned from `history` (the training
window kept by the model) plus the batch being scored, so one batch of a few
days is judged against weeks of behaviour, and a slow attack cannot quietly
become its own baseline.

Records whose time is only the upload time (`time_source == "server_receipt"`: queued by a door
across a power cut, OQ-4) say nothing about when the access happened. They do not teach habits and
get neutral values for every hour-of-day and minute-window feature (the entity's usual hour, no
deviation, only themselves in the 2/10-minute windows, a usual gap), so an upload at 3 a.m. is not
an "unusual time of day". Their decision, reason, door and RSSI still count, and so do the multi-day
windows (a few hours of error do not matter there).
"""
from __future__ import annotations

import numpy as np
import pandas as pd

SECURITY = {"REPLAYED", "BAD_SIGNATURE", "STALE_CHALLENGE", "WRONG_DOOR", "REVOKED", "BAD_FORMAT", "RATE_LIMITED"}
# A disabled door is reported as DOOR_UNKNOWN by the policy engine (ce_security/protocol/reasons.py).
POLICY = {"NO_PERMISSION", "OUTSIDE_SCHEDULE", "USER_REVOKED", "USER_INACTIVE", "DOOR_UNKNOWN"}
REVOKED_REASONS = {"USER_REVOKED", "REVOKED"}

FEATURES = [
    "hour_sin", "hour_cos", "is_weekend", "is_denied", "is_security_reason", "is_policy_reason",
    "door_familiarity", "hour_deviation", "denials_10min", "events_2min", "doors_2min", "log_gap_s", "rssi",
    # slow and stealthy attacks (CE ML task 18)
    "is_revoked", "hours_outside_habit", "doors_10min", "denials_7d", "denied_doors_7d",
    "off_habit_7d", "multi_door_7d",
]

MIN_HABIT_EVENTS = 8          # fewer events than this: too little history to call an hour unusual
UPLOAD_TIME = "server_receipt"  # AccessLog.timeSource: `time` is when the record reached the backend
OFF_HABIT_HOURS = 0.5         # an entry this far outside the usual band counts as a weak signal


def _prepare(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    df["time"] = pd.to_datetime(df["time"], utc=True).dt.tz_convert("Europe/Istanbul")
    user = df["user_id"].astype(object).where(df["user_id"].notna(), None)
    df["entity"] = [u if u is not None else f"door:{d}" for u, d in zip(user, df["door_id"])]
    source = df["time_source"] if "time_source" in df.columns else pd.Series(None, index=df.index, dtype=object)
    df["_exact"] = (source != UPLOAD_TIME).to_numpy()
    return df


def _windows(df: pd.DataFrame, half: pd.Timedelta) -> dict[str, np.ndarray]:
    """Per event, over the same entity's events within +/- half of it: event count, denials,
    distinct doors, distinct doors with a denial. Centered windows are fine because scoring is
    a batch job over past logs, not a real-time gate; they let every event of a burst or of a
    multi-day campaign look like the whole pattern, not only its last event.
    `df` must be sorted by entity and time."""
    n = len(df)
    out = {k: np.zeros(n) for k in ("count", "denied", "doors", "denied_doors")}
    pos = {idx: i for i, idx in enumerate(df.index)}
    for _, g in df.groupby("entity", sort=False):
        t = g["time"].to_numpy(dtype="datetime64[ns]").astype("int64")
        d = (g["event"] == "DENIED").to_numpy()
        door = g["door_id"].astype(str).to_numpy()
        csum = np.concatenate([[0.0], np.cumsum(d)])
        lo = np.searchsorted(t, t - half.value, side="left")
        hi = np.searchsorted(t, t + half.value, side="right")
        for k, idx in enumerate(g.index):
            i, a, b = pos[idx], lo[k], hi[k]
            out["count"][i] = b - a
            out["denied"][i] = csum[b] - csum[a]
            out["doors"][i] = len(set(door[a:b]))
            out["denied_doors"][i] = len(set(door[a:b][d[a:b]]))
    return out


def _window_sum(df: pd.DataFrame, flag: np.ndarray, half: pd.Timedelta) -> np.ndarray:
    """Per event, how many of the same entity's events within +/- half have `flag` set.
    `df` sorted by entity and time; `flag` aligned with df's rows."""
    out = np.zeros(len(df))
    flag = np.asarray(flag, dtype=float)
    start = 0
    for _, g in df.groupby("entity", sort=False):
        n = len(g)
        t = g["time"].to_numpy(dtype="datetime64[ns]").astype("int64")
        csum = np.concatenate([[0.0], np.cumsum(flag[start:start + n])])
        lo = np.searchsorted(t, t - half.value, side="left")
        hi = np.searchsorted(t, t + half.value, side="right")
        out[start:start + n] = csum[hi] - csum[lo]
        start += n
    return out


def build_features(df: pd.DataFrame, history: pd.DataFrame | None = None) -> pd.DataFrame:
    """One feature row per event of `df`, same index. `history`: earlier events of the same
    deployment, used only as context (habits and multi-day windows), never returned."""
    target = _prepare(df)
    target["_orig"] = target.index                          # the caller's index, restored at the end
    if history is not None and len(history):
        past = _prepare(history)
        past = past[~past["event_id"].isin(set(target["event_id"]))]
        full = pd.concat([past.assign(_target=False), target.assign(_target=True)])
    else:
        full = target.assign(_target=True)
    full = full.reset_index(drop=True).sort_values(["time", "event_id"], kind="stable")

    exact = full["_exact"].astype(bool)
    hour = full["time"].dt.hour + full["time"].dt.minute / 60
    weekend = (full["time"].dt.weekday >= 5).astype(float)
    # Habits come from exact times only; an upload-time record takes its entity's usual hour and day type.
    exact_hour = hour.where(exact)
    usual_hour = exact_hour.groupby(full["entity"]).transform("median")
    usual_hour = usual_hour.fillna(exact_hour.median() if exact.any() else 12.0)
    usual_weekend = weekend.where(exact).groupby(full["entity"]).transform("mean").fillna(0.0).round()
    hour = hour.where(exact, usual_hour)
    f = pd.DataFrame(index=full.index)
    f["hour_sin"] = np.sin(2 * np.pi * hour / 24)
    f["hour_cos"] = np.cos(2 * np.pi * hour / 24)
    f["is_weekend"] = weekend.where(exact, usual_weekend)
    f["is_denied"] = (full["event"] == "DENIED").astype(float)
    f["is_security_reason"] = full["reason"].isin(SECURITY).astype(float)
    f["is_policy_reason"] = full["reason"].isin(POLICY).astype(float)
    f["is_revoked"] = full["reason"].isin(REVOKED_REASONS).astype(float)

    # How usual is this door, and this hour, for this entity?
    pair = full.groupby(["entity", "door_id"], dropna=False)["event_id"].transform("count")
    total = full.groupby("entity")["event_id"].transform("count")
    f["door_familiarity"] = pair / total
    by = exact_hour.groupby(full["entity"])
    diff = (hour - usual_hour).abs()
    f["hour_deviation"] = np.minimum(diff, 24 - diff).where(exact, 0.0)
    # Distance (hours) outside the entity's usual 5th-95th percentile band: 0 inside the habit.
    # Unlike the median, the band is not moved much by a handful of drifting entries.
    lo, hi = by.transform(lambda h: h.quantile(0.05)), by.transform(lambda h: h.quantile(0.95))
    outside = (np.maximum(lo - hour, 0) + np.maximum(hour - hi, 0)).fillna(0.0)
    exact_total = exact.groupby(full["entity"]).transform("sum")
    f["hours_outside_habit"] = outside.where((exact_total >= MIN_HABIT_EVENTS) & exact, 0.0)

    full = full.sort_values(["entity", "time", "event_id"], kind="stable")
    # Minute windows over exact times only: a door's whole queue arrives with one upload time and would
    # look like a burst. An upload-time record counts only itself.
    timed = full[full["_exact"].astype(bool)]
    w10m = _windows(timed, pd.Timedelta(minutes=10))
    w2m = _windows(timed, pd.Timedelta(minutes=2))
    w7d = _windows(full, pd.Timedelta(days=3.5))
    alone = full.index[~full["_exact"].astype(bool).to_numpy()]
    f.loc[timed.index, "denials_10min"] = w10m["denied"]
    f.loc[timed.index, "doors_10min"] = w10m["doors"]
    f.loc[timed.index, "events_2min"] = w2m["count"]
    f.loc[timed.index, "doors_2min"] = w2m["doors"]
    f.loc[alone, "denials_10min"] = f.loc[alone, "is_denied"]
    f.loc[alone, ["doors_10min", "events_2min", "doors_2min"]] = 1.0
    f.loc[full.index, "denials_7d"] = w7d["denied"]
    f.loc[full.index, "denied_doors_7d"] = w7d["denied_doors"]
    # Slow attacks repeat a weak signal day after day: count it over the surrounding week.
    week = pd.Timedelta(days=3.5)
    off = (f.loc[full.index, "hours_outside_habit"] > OFF_HABIT_HOURS).to_numpy()
    multi = (f.loc[full.index, "doors_10min"] >= 2).to_numpy()
    f.loc[full.index, "off_habit_7d"] = _window_sum(full, off, week)
    f.loc[full.index, "multi_door_7d"] = _window_sum(full, multi, week)

    gap = timed.groupby("entity")["time"].diff().dt.total_seconds()
    log_gap = np.log1p(gap.reindex(f.index).fillna(86_400).clip(lower=0))
    usual_gap = log_gap.where(full["_exact"].astype(bool)).groupby(full["entity"]).transform("median")
    f["log_gap_s"] = log_gap.where(full["_exact"].astype(bool), usual_gap.fillna(np.log1p(86_400)))
    f["rssi"] = pd.to_numeric(full["rssi"], errors="coerce").reindex(f.index).fillna(-60.0)

    keep = full["_target"].reindex(f.index).to_numpy(dtype=bool)
    out = f.loc[keep, FEATURES].astype(float)
    out.index = full["_orig"].reindex(out.index).to_numpy()
    return out.sort_index()
