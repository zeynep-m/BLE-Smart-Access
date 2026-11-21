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


ADMIN = frozenset({"admin"})
OPERATOR = frozenset({"admin", "security"})

REGISTRY: dict[str, Function] = {f.name: f for f in [
    Function("count_events", "Number of granted and denied accesses in the last N hours, optionally for one door.",
             {"hours": int, "door_id": str}, OPERATOR, count_events),
    Function("denial_reasons", "Why accesses were denied in the last N hours.", {"hours": int}, OPERATOR, denial_reasons),
    Function("user_activity", "One user's accesses in the last N hours. Personal data: admins only.",
             {"user_id": str, "hours": int}, ADMIN, user_activity),
    Function("top_risky_events", "The events the risk model scored as most unusual (advisory).",
             {"limit": int}, OPERATOR, top_risky_events),
]}


def allowed_for(role: str) -> list[Function]:
    return [f for f in REGISTRY.values() if role in f.roles]
