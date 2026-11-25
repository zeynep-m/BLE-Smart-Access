"""The only operations the administrator assistant can perform.

The language model never writes queries. It can only pick one of these
functions, each permission-checked and returning structured values, so every
number the assistant states can be traced back to a function result.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Callable

import pandas as pd

from ..sources import FrameSource, LogSource, RestSource  # noqa: F401  (re-exported)


@dataclass(frozen=True)
class Function:
    name: str
    description: str
    params: dict[str, type]
    roles: frozenset[str]
    run: Callable[..., dict]


def _since(df: pd.DataFrame, hours: int) -> pd.DataFrame:
    end = df["time"].max() if len(df) else datetime.now(timezone.utc)
    return df[df["time"] > end - timedelta(hours=hours)]


def count_events(src: LogSource, hours: int = 24, door_id: str | None = None) -> dict:
    df = _since(src.records(), hours)
    if door_id is not None:
        df = df[df["door_id"] == door_id]
    return {"hours": hours, "door_id": door_id, "granted": int((df["event"] == "GRANTED").sum()),
            "denied": int((df["event"] == "DENIED").sum())}


def denial_reasons(src: LogSource, hours: int = 24) -> dict:
    df = _since(src.records(), hours)
    counts = df[df["event"] == "DENIED"]["reason"].value_counts()
    return {"hours": hours, "reasons": {str(k): int(v) for k, v in counts.items()}}


def user_activity(src: LogSource, user_id: str, hours: int = 24) -> dict:
    df = _since(src.records(), hours)
    df = df[df["user_id"] == user_id]
    return {"user_id": user_id, "hours": hours, "events": int(len(df)),
            "denied": int((df["event"] == "DENIED").sum()),
            "doors": sorted(str(d) for d in df["door_id"].unique())}


def top_risky_events(src: LogSource, limit: int = 5) -> dict:
    risk = getattr(src, "risk", None)
    if risk is None or risk.empty:
        return {"limit": limit, "events": []}
    top = risk.sort_values("risk", ascending=False).head(limit).merge(
        src.records()[["event_id", "user_id", "door_id", "reason"]], on="event_id")
    return {"limit": limit, "events": [
        {"event_id": str(r.event_id), "user_id": None if pd.isna(r.user_id) else str(r.user_id), "door_id": str(r.door_id),
         "reason": str(r.reason), "risk": float(r.risk)} for r in top.itertuples()]}


def busiest_doors(src: LogSource, hours: int = 24, limit: int = 5) -> dict:
    df = _since(src.records(), hours)
    counts = df["door_id"].dropna().value_counts().head(limit)
    return {
        "hours": hours,
        "doors": [
            {"door_id": str(door), "attempts": int(count)}
            for door, count in counts.items()
        ],
    }


def busiest_hours(src: LogSource, hours: int = 24) -> dict:
    df = _since(src.records(), hours)
    counts = df["time"].dt.hour.value_counts().sort_values(ascending=False)
    return {
        "hours": hours,
        "busiest_hours": [
            {"hour_utc": int(hour), "attempts": int(count)}
            for hour, count in counts.items()
        ],
    }


def repeated_denials(src: LogSource, hours: int = 24, limit: int = 5) -> dict:
    df = _since(src.records(), hours)
    denied = df[df["event"] == "DENIED"]
    counts = denied["user_id"].dropna().value_counts().head(limit)
    return {
        "hours": hours,
        "users": [
            {"user_id": str(user), "denials": int(count)}
            for user, count in counts.items()
        ],
    }


def door_denial_rates(src: LogSource, hours: int = 24) -> dict:
    df = _since(src.records(), hours).dropna(subset=["door_id"])
    result = []
    for door, group in df.groupby("door_id"):
        total = len(group)
        denied = int((group["event"] == "DENIED").sum())
        result.append({
            "door_id": str(door),
            "attempts": total,
            "denied": denied,
            "denial_rate": round(denied / total, 4),
        })
    result.sort(key=lambda x: (-x["denial_rate"], x["door_id"]))
    return {"hours": hours, "doors": result}


def daily_access_trends(src: LogSource, days: int = 7) -> dict:
    if not 1 <= days <= 365:
        raise ValueError("days must be between 1 and 365")
    df = src.records()
    if df.empty:
        return {"days": days, "daily": []}
    end = df["time"].max()
    start = end.floor("D") - pd.Timedelta(days=days - 1)
    df = df[df["time"] >= start].copy()
    df["day"] = df["time"].dt.strftime("%Y-%m-%d")
    daily = []
    for day, group in df.groupby("day", sort=True):
        daily.append({
            "date": day,
            "granted": int((group["event"] == "GRANTED").sum()),
            "denied": int((group["event"] == "DENIED").sum()),
        })
    return {"days": days, "daily": daily}


# Door schedules are in local time (Istanbul), log times are stored in UTC.
LOCAL_TZ = "Europe/Istanbul"


def after_hours_access(
    src: LogSource, hours: int = 168,
    start_hour: int = 9, end_hour: int = 18
) -> dict:
    if not (0 <= start_hour < end_hour <= 24):
        raise ValueError("Invalid working hours")
    df = _since(src.records(), hours)
    hour = df["time"].dt.tz_convert(LOCAL_TZ).dt.hour
    outside = df[(hour < start_hour) | (hour >= end_hour)]
    return {
        "hours": hours,
        "timezone": LOCAL_TZ,
        "working_hours": f"{start_hour:02d}:00-{end_hour:02d}:00",
        "outside_attempts": int(len(outside)),
        "outside_denied": int((outside["event"] == "DENIED").sum()),
    }


def user_access_summary(src: LogSource, user_id: str, hours: int = 168) -> dict:
    df = _since(src.records(), hours)
    df = df[df["user_id"] == user_id]
    return {
        "user_id": user_id,
        "hours": hours,
        "total": int(len(df)),
        "granted": int((df["event"] == "GRANTED").sum()),
        "denied": int((df["event"] == "DENIED").sum()),
        "unique_doors": int(df["door_id"].nunique()),
    }


def suspicious_access_patterns(
    src: LogSource, hours: int = 24,
    threshold: int = 3, window_minutes: int = 10
) -> dict:
    if threshold < 2 or window_minutes < 1:
        raise ValueError("Invalid threshold or window")
    df = _since(src.records(), hours)
    df = df[
        (df["event"] == "DENIED") & df["user_id"].notna()
    ].sort_values("time")
    matches = []
    for user, group in df.groupby("user_id"):
        times = group["time"].tolist()
        left = 0
        for right, current in enumerate(times):
            while current - times[left] > pd.Timedelta(minutes=window_minutes):
                left += 1
            if right - left + 1 >= threshold:
                matches.append({
                    "user_id": str(user),
                    "denials_in_window": right - left + 1,
                    "window_minutes": window_minutes,
                })
                break
    return {"hours": hours, "patterns": matches}









ADMIN = frozenset({"admin"})
OPERATOR = frozenset({"admin", "security"})

REGISTRY: dict[str, Function] = {f.name: f for f in [
    # Existing functions
    Function(
        "count_events",
        "Number of granted and denied accesses in the last N hours, optionally for one door.",
        {"hours": int, "door_id": str},
        OPERATOR,
        count_events,
    ),
    Function(
        "denial_reasons",
        "Why accesses were denied in the last N hours.",
        {"hours": int},
        OPERATOR,
        denial_reasons,
    ),
    Function(
        "user_activity",
        "One user's accesses in the last N hours. Personal data: admins only.",
        {"user_id": str, "hours": int},
        ADMIN,
        user_activity,
    ),
    Function(
        "top_risky_events",
        "The events the risk model scored as most unusual (advisory).",
        {"limit": int},
        OPERATOR,
        top_risky_events,
    ),

    # Task 19: Eight new question types
    Function(
        "busiest_doors",
        "Doors with the highest number of access attempts.",
        {"hours": int, "limit": int},
        OPERATOR,
        busiest_doors,
    ),
    Function(
        "busiest_hours",
        "Hours of day with the most access attempts, in UTC.",
        {"hours": int},
        OPERATOR,
        busiest_hours,
    ),
    Function(
        "repeated_denials",
        "Users with the most denied access attempts. Admin only.",
        {"hours": int, "limit": int},
        ADMIN,
        repeated_denials,
    ),
    Function(
        "door_denial_rates",
        "Denial rates for each door.",
        {"hours": int},
        OPERATOR,
        door_denial_rates,
    ),
    Function(
        "daily_access_trends",
        "Daily granted and denied access counts over the last N calendar days.",
        {"days": int},
        OPERATOR,
        daily_access_trends,
    ),
    Function(
        "after_hours_access",
        "Access attempts outside working hours, in local time (Europe/Istanbul).",
        {"hours": int, "start_hour": int, "end_hour": int},
        OPERATOR,
        after_hours_access,
    ),
    Function(
        "user_access_summary",
        "Access summary for a specific user. Admin only.",
        {"user_id": str, "hours": int},
        ADMIN,
        user_access_summary,
    ),
    Function(
        "suspicious_access_patterns",
        "Users with repeated denied attempts in a short time. Admin only.",
        {"hours": int, "threshold": int, "window_minutes": int},
        ADMIN,
        suspicious_access_patterns,
    ),
]}


def allowed_for(role: str) -> list[Function]:
    return [f for f in REGISTRY.values() if role in f.roles]
