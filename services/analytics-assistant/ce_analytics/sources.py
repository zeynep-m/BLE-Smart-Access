"""Where the analytics service gets access events from.

The report (Section 3.2) has the risk component read events through the
backend REST API, never from PostgreSQL directly. The backend's route is
`GET /api/v1/access-logs` (contracts/api/openapi.yaml, `AccessLog`); this
module converts those objects into the internal analytics frame, one row per
log entry:

    event_id   str                  AccessLog.id, opaque (`evt-<uuid>` door event, `dec-<n>` issuance decision)
    time       datetime (UTC)       AccessLog.occurredAt, or receivedAt when the door could not tell (null)
    user_id    str | None           AccessLog.userId
    door_id    str | None           AccessLog.doorId
    event      "GRANTED"|"DENIED"   AccessLog.decision
    reason     str                  AccessLog.reasonCode
    rssi       float | None         AccessLog.rssi
    source     "issuance"|"device"  AccessLog.source
    time_source str | None          AccessLog.timeSource (device_uptime, server_receipt, server_clock)

Risk scores travel the other way too: `score_job` writes them to the backend,
which returns each one as `AccessLog.riskScore` (0-1, same scale as
model.py). `risk_from_access_logs` turns those into the risk table the
assistant's `top_risky_events` reads, so the assistant sees the stored scores
without re-running the model.

The service authenticates to the backend the way the contract describes:
`POST /auth/service-token` with its client credentials (clientId `ce-risk` or
`ce-assistant`) gives a 5-minute bearer token; RestSource refreshes it itself.
"""

from __future__ import annotations

import json
import time
import urllib.parse
import urllib.request
from typing import Callable, Protocol

import pandas as pd

COLUMNS = ["event_id", "time", "user_id", "door_id", "event", "reason", "rssi", "source", "time_source"]
PAGE_LIMIT = 200                      # contract: Limit parameter, maximum 200
MAX_PAGES = 5_000                     # stops a backend that never ends its cursor


class LogSource(Protocol):
    risk: pd.DataFrame | None

    def records(self) -> pd.DataFrame: ...


def from_access_logs(rows: list[dict] | pd.DataFrame) -> pd.DataFrame:
    """Convert API `AccessLog` objects to the analytics frame."""
    rows = rows.to_dict("records") if isinstance(rows, pd.DataFrame) else rows
    if not rows:
        return pd.DataFrame(columns=COLUMNS)
    out = []
    for r in rows:
        when = r.get("occurredAt") or r.get("receivedAt")
        if when is None:
            continue                                   # an event without any time cannot be placed
        out.append({
            "event_id": str(r["id"]), "time": when, "user_id": r.get("userId"), "door_id": r.get("doorId"),
            "event": str(r["decision"]).upper(), "reason": r.get("reasonCode") or "", "rssi": r.get("rssi"),
            "source": r.get("source", "device"), "time_source": r.get("timeSource"),
        })
    df = pd.DataFrame(out, columns=COLUMNS)
    if df.empty:
        return df
    df["time"] = pd.to_datetime(df["time"], utc=True, format="ISO8601")
    df["rssi"] = pd.to_numeric(df["rssi"], errors="coerce")
    return df.reset_index(drop=True)


def one_row_per_attempt(df: pd.DataFrame) -> pd.DataFrame:
    """The frame the risk model learns from: one row per access attempt.

    With SW-T13 (PR #61) `GET /access-logs` lists credential decisions (`source: issuance`) next
    to door events (`source: device`). A granted decision is followed by the door's own event for
    the same attempt, so the model would count that attempt twice; a denied one never reaches the
    door. Keep the door events and the denied decisions, as in the synthetic logs the model was
    tuned on. The assistant still sees every row."""
    if df.empty or "source" not in df.columns:
        return df
    granted_issuance = (df["source"] == "issuance") & (df["event"] == "GRANTED")
    return df[~granted_issuance].reset_index(drop=True)


def known_time(df: pd.DataFrame) -> pd.DataFrame:
    """Rows whose time is the access time. `timeSource: server_receipt` (PR #50) marks a door record
    written before the door's last reboot: its time is when it was uploaded, so every such record of
    one upload gets the same time. The model's hour, gap and burst features would read that as many
    accesses at once, so these rows are neither learned from nor scored (their riskScore stays null).
    They are rare, and an offline grant among them is flagged for admin review anyway (ADR-0003)."""
    if df.empty or "time_source" not in df.columns:
        return df
    return df[df["time_source"] != "server_receipt"].reset_index(drop=True)


def for_model(df: pd.DataFrame) -> pd.DataFrame:
    """What the risk model learns from and scores: one row per attempt, at a known time."""
    return known_time(one_row_per_attempt(df))


RISK_COLUMNS = ["event_id", "risk", "flagged", "risk_label"]
SUSPICIOUS, ANOMALOUS = 0.5, 0.8      # same thresholds as model.py (iforest-3 calibration)


def risk_from_access_logs(rows: list[dict] | pd.DataFrame) -> pd.DataFrame | None:
    """Risk table from `AccessLog.riskScore`, or None when no row carries a score.

    Rows without a time are skipped as in `from_access_logs`, so every event_id
    here is also in the records frame. Scores outside 0-1 are ignored."""
    rows = rows.to_dict("records") if isinstance(rows, pd.DataFrame) else (rows or [])
    out = []
    for r in rows:
        score = r.get("riskScore")
        if (r.get("occurredAt") or r.get("receivedAt")) is None or isinstance(score, bool):
            continue
        try:
            score = float(score)
        except (TypeError, ValueError):
            continue
        if not 0.0 <= score <= 1.0:                    # also drops NaN
            continue
        label = "normal" if score < SUSPICIOUS else ("anomalous" if score >= ANOMALOUS else "suspicious")
        out.append({"event_id": str(r["id"]), "risk": score, "flagged": score >= SUSPICIOUS, "risk_label": label})
    return pd.DataFrame(out, columns=RISK_COLUMNS) if out else None


class FrameSource:
    """Events already in memory (synthetic data, tests, or a batch the backend posted)."""

    def __init__(self, df: pd.DataFrame, risk: pd.DataFrame | None = None):
        self.df = df.copy()
        self.df["time"] = pd.to_datetime(self.df["time"], utc=True)
        self.risk = risk

    def records(self) -> pd.DataFrame:
        return self.df


class RestSource:
    """Live events from the backend (`GET /api/v1/access-logs`, cursor pagination).

    Give either a ready bearer `token`, or `client_id` + `client_secret` to obtain
    and refresh service tokens through `POST /auth/service-token`. `fetch` is the
    HTTP function (method, url, headers, body) -> parsed JSON; tests replace it."""

    def __init__(self, base_url: str, token: str = "", *, client_id: str = "", client_secret: str = "",
                 path: str = "/api/v1/access-logs", hours: int | None = None, since: str | None = None,
                 fetch: Callable[[str, str, dict, bytes | None], dict] | None = None,
                 clock: Callable[[], float] = time.time):
        self.base_url, self.path, self.hours, self.since = base_url.rstrip("/"), path, hours, since
        self._static_token, self.client_id, self.client_secret = token, client_id, client_secret
        self._fetch = fetch or _urllib_fetch
        self._clock = clock
        self._token = ("", 0.0)
        self._risk: pd.DataFrame | None = None
        self._prefetched: pd.DataFrame | None = None

    @property
    def risk(self) -> pd.DataFrame | None:
        """Stored scores from the backend. Reading it before records() fetches the
        logs once; the next records() call reuses that fetch instead of a second one."""
        if self._risk is None and self._prefetched is None:
            self._prefetched = self.records()
        return self._risk

    @risk.setter
    def risk(self, value: pd.DataFrame | None) -> None:
        self._risk = value

    def _bearer(self) -> str:
        if self._static_token:
            return self._static_token
        token, expires = self._token
        if token and self._clock() < expires - 30:
            return token
        res = self._fetch("POST", f"{self.base_url}/api/v1/auth/service-token", {"Content-Type": "application/json"},
                          json.dumps({"clientId": self.client_id, "clientSecret": self.client_secret}).encode())
        self._token = (res["accessToken"], self._clock() + int(res.get("expiresIn", 300)))
        return self._token[0]

    def records(self) -> pd.DataFrame:
        if self._prefetched is not None:
            df, self._prefetched = self._prefetched, None
            return df
        rows: list[dict] = []
        cursor = None
        for _ in range(MAX_PAGES):
            query = {"limit": PAGE_LIMIT}
            if cursor:
                query["cursor"] = cursor
            if self.since:
                query["from"] = self.since
            elif self.hours:
                since = pd.Timestamp.now("UTC").floor("s") - pd.Timedelta(hours=self.hours)
                query["from"] = since.strftime("%Y-%m-%dT%H:%M:%SZ")
            page = self._fetch("GET", f"{self.base_url}{self.path}?{urllib.parse.urlencode(query)}",
                               {"Authorization": f"Bearer {self._bearer()}"}, None)
            rows += page.get("data", [])
            cursor = (page.get("page") or {}).get("nextCursor")
            if not cursor:
                df = from_access_logs(rows)
                stored = risk_from_access_logs(rows)
                if stored is not None:                 # keep a risk table set by the caller when none is stored
                    self._risk = stored
                return df
        raise RuntimeError("access-logs pagination did not end")

    def post_json(self, path: str, body) -> dict:
        """Authenticated JSON POST to the backend (used to write risk scores, scope risk:write)."""
        return self._fetch("POST", f"{self.base_url}{path}",
                           {"Authorization": f"Bearer {self._bearer()}", "Content-Type": "application/json"},
                           json.dumps(body).encode())


def _urllib_fetch(method: str, url: str, headers: dict, body: bytes | None) -> dict:
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=10) as r:       # noqa: S310 (URL comes from our own configuration)
        return json.load(r)
