
import pandas as pd
import pytest

from ce_analytics.assistant.functions import REGISTRY, allowed_for
from ce_analytics.sources import FrameSource


@pytest.fixture
def source():
    data = pd.DataFrame([
        {"event_id": "1", "time": "2026-11-20T08:00:00Z",
         "door_id": "A", "user_id": "u1", "event": "GRANTED", "reason": ""},
        {"event_id": "2", "time": "2026-11-20T08:02:00Z",
         "door_id": "A", "user_id": "u1", "event": "DENIED", "reason": "revoked"},
        {"event_id": "3", "time": "2026-11-20T08:04:00Z",
         "door_id": "A", "user_id": "u1", "event": "DENIED", "reason": "revoked"},
        {"event_id": "4", "time": "2026-11-20T08:06:00Z",
         "door_id": "B", "user_id": "u1", "event": "DENIED", "reason": "revoked"},
        {"event_id": "5", "time": "2026-11-20T10:00:00Z",
         "door_id": "B", "user_id": "u2", "event": "GRANTED", "reason": ""},
        {"event_id": "6", "time": "2026-11-19T22:00:00Z",
         "door_id": "B", "user_id": "u2", "event": "DENIED", "reason": "expired"},
    ])
    data["time"] = pd.to_datetime(data["time"], utc=True)
    return FrameSource(data)


def run(name, source, **kwargs):
    return REGISTRY[name].run(source, **kwargs)


def test_busiest_doors(source):
    result = run("busiest_doors", source)
    assert result["doors"][0] == {"door_id": "A", "attempts": 3}


def test_busiest_hours(source):
    result = run("busiest_hours", source)
    assert result["busiest_hours"][0] == {"hour_utc": 8, "attempts": 4}


def test_repeated_denials(source):
    result = run("repeated_denials", source)
    assert result["users"][0] == {"user_id": "u1", "denials": 3}


def test_door_denial_rates(source):
    result = run("door_denial_rates", source)
    doors = {d["door_id"]: d for d in result["doors"]}
    assert doors["A"]["denied"] == 2
    assert doors["A"]["denial_rate"] == pytest.approx(2 / 3, abs=0.0001)
    assert doors["B"]["denial_rate"] == pytest.approx(2 / 3, abs=0.0001)


def test_daily_access_trends(source):
    result = run("daily_access_trends", source, days=2)
    daily = {d["date"]: d for d in result["daily"]}
    assert daily["2026-11-19"]["denied"] == 1
    assert daily["2026-11-20"]["granted"] == 2
    assert daily["2026-11-20"]["denied"] == 3


def test_after_hours_access(source):
    # Log times are UTC; working hours are Istanbul time (UTC+3).
    # 08:00-10:00 UTC = 11:00-13:00 Istanbul (inside),
    # 2026-11-19 22:00 UTC = 01:00 Istanbul (outside, denied).
    result = run("after_hours_access", source)
    assert result["timezone"] == "Europe/Istanbul"
    assert result["outside_attempts"] == 1
    assert result["outside_denied"] == 1


def test_user_access_summary(source):
    result = run("user_access_summary", source, user_id="u1")
    assert result["total"] == 4
    assert result["granted"] == 1
    assert result["denied"] == 3
    assert result["unique_doors"] == 2


def test_suspicious_access_patterns(source):
    result = run("suspicious_access_patterns", source)
    assert len(result["patterns"]) == 1
    assert result["patterns"][0]["user_id"] == "u1"
    assert result["patterns"][0]["denials_in_window"] == 3


def test_admin_only_functions():
    security_names = {f.name for f in allowed_for("security")}
    for name in (
        "repeated_denials",
        "user_access_summary",
        "suspicious_access_patterns",
    ):
        assert name not in security_names
