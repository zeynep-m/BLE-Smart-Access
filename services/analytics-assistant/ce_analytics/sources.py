"""Where the analytics service gets access events from.

Internal analytics frame (one row per door event):
    event_id   str (UUID)        access_events.event_id
    time       datetime (UTC)    access_events.occurred_at_device
    user_id    str | None        access_events.user_id
    door_id    str               access_events.door_id
    event      "GRANTED"|"DENIED" access_events.decision, upper-cased
    reason     str               access_events.reason_code
    rssi       float | None      rssi_dbm, if the backend stores it (see docs/architecture/ce-schema-requests.md)

The report (Section 3.2) has the risk component read events through the
backend REST API, never from PostgreSQL directly: RestSource does that.
"""

from __future__ import annotations

import json
import urllib.request
from typing import Protocol

import pandas as pd

COLUMNS = ["event_id", "time", "user_id", "door_id", "event", "reason", "rssi"]


class LogSource(Protocol):
    risk: pd.DataFrame | None

    def records(self) -> pd.DataFrame: ...


def from_access_events(rows: list[dict] | pd.DataFrame) -> pd.DataFrame:
    """Convert access_events rows (as the backend returns them) to the analytics frame."""
    df = pd.DataFrame(rows).copy()
    if df.empty:
        return pd.DataFrame(columns=COLUMNS)
    df = df.rename(columns={"occurred_at_device": "time", "reason_code": "reason", "rssi_dbm": "rssi"})
    if "decision" in df.columns:
        df["event"] = df["decision"].astype(str).str.upper()
    if "rssi" not in df.columns:
        df["rssi"] = None
    df["time"] = pd.to_datetime(df["time"], utc=True, format="ISO8601")
    df["rssi"] = pd.to_numeric(df["rssi"], errors="coerce")
    return df[COLUMNS].reset_index(drop=True)


class FrameSource:
    """Events already in memory (synthetic data, tests, or a batch the backend posted)."""

    def __init__(self, df: pd.DataFrame, risk: pd.DataFrame | None = None):
        self.df = df.copy()
        self.df["time"] = pd.to_datetime(self.df["time"], utc=True)
        self.risk = risk

    def records(self) -> pd.DataFrame:
        return self.df


class RestSource:
    """Live events from the backend. The route is the Software team's
    (contracts/api); configure it here once it is fixed."""

    def __init__(self, base_url: str, token: str, path: str = "/api/v1/admin/access-events?limit=100000"):
        self.base_url, self.token, self.path = base_url.rstrip("/"), token, path
        self.risk = None

    def records(self) -> pd.DataFrame:
        req = urllib.request.Request(f"{self.base_url}{self.path}", headers={"Authorization": f"Bearer {self.token}"})
        with urllib.request.urlopen(req, timeout=10) as r:
            payload = json.load(r)
        rows = payload.get("events", payload) if isinstance(payload, dict) else payload
        return from_access_events(rows)
