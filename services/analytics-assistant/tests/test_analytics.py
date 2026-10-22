import sys
from pathlib import Path

import pandas as pd
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ce_analytics.api import create_app  # noqa: E402
from ce_analytics.assistant import Assistant, KeywordRouter, is_grounded  # noqa: E402
from ce_analytics.features import FEATURES, build_features  # noqa: E402
from ce_analytics.generate_logs import DOORS, generate  # noqa: E402
from ce_analytics.model import RiskModel  # noqa: E402
from ce_analytics.sources import FrameSource, from_access_events  # noqa: E402

LOGS = generate(days=7, seed=3)
USER = LOGS.user_id.iloc[0]
DOOR = DOORS[3]


@pytest.fixture(scope="module")
def src():
    return FrameSource(LOGS, RiskModel(n_estimators=50).fit(LOGS).score(LOGS))


def test_one_feature_row_per_event_and_no_label_leakage():
    f = build_features(LOGS)
    assert len(f) == len(LOGS) and list(f.columns) == FEATURES
    assert not f.isna().any().any()
    assert "label" not in f.columns and "anomaly_type" not in f.columns


def test_scores_are_bounded_and_aligned():
    s = RiskModel(n_estimators=50).fit(LOGS).score(LOGS)
    assert len(s) == len(LOGS) and ((s.risk >= 0) & (s.risk <= 1)).all()
    assert sorted(s.event_id) == sorted(LOGS.event_id)


def test_access_events_rows_convert_to_the_analytics_frame():
    rows = [{"event_id": "e1", "door_id": DOOR, "device_id": "d", "device_sequence": 1, "user_id": USER,
             "credential_ref": None, "decision": "denied", "reason_code": "TOO_FAR",
             "occurred_at_device": "2026-10-07T07:00:00+00:00", "time_source": "device_uptime", "rssi_dbm": -81}]
    df = from_access_events(rows)
    assert df.iloc[0].event == "DENIED" and df.iloc[0].reason == "TOO_FAR" and df.iloc[0].rssi == -81
    assert str(df.iloc[0].time) == "2026-10-07 07:00:00+00:00"


def test_questions_route_to_permitted_functions_and_answers_are_grounded(src):
    a = Assistant(KeywordRouter(), src, role="admin")
    for q, fn in [
        ("How many accesses in the last 24 hours?", "count_events"),
        (f"How many at door {DOOR} in the last 48 hours?", "count_events"),
        ("Why were people denied this week?", "denial_reasons"),
        (f"What did user {USER} do in the last 72 hours?", "user_activity"),
        ("Show me suspicious events", "top_risky_events"),
        ("Son 24 saatte kaç giriş oldu?", "count_events"),
    ]:
        ans = a.ask(q)
        assert ans.function == fn, q
        assert ans.grounded, f"{q} -> {ans.text}"


def test_role_without_permission_gets_no_personal_data(src):
    ans = Assistant(KeywordRouter(), src, role="security").ask(f"What did user {USER} do today?")
    assert ans.result is None and "not available" in ans.text


def test_router_cannot_invent_functions_or_arguments(src):
    class Rogue:
        def route(self, q, f):
            return ("drop_table", {})

    class BadArgs:
        def route(self, q, f):
            return ("user_activity", {"user_id": "1 OR 1=1", "hours": 24})

    assert Assistant(Rogue(), src, role="admin").ask("x").result is None
    assert Assistant(BadArgs(), src, role="admin").ask("x").result is None


def test_grounding_check_catches_fabricated_numbers():
    r = {"hours": 24, "granted": 40, "denied": 3}
    assert is_grounded("In the last 24 hours: 40 granted, 3 denied.", r)
    assert not is_grounded("In the last 24 hours: 41 granted, 3 denied.", r)


def test_http_api_scores_posted_events_and_answers(monkeypatch):
    c = TestClient(create_app(internal_token="t"))
    events = [{"event_id": r.event_id, "door_id": r.door_id, "user_id": r.user_id,
               "decision": r.event.lower(), "reason_code": r.reason,
               "occurred_at_device": pd.Timestamp(r.time).isoformat(), "rssi_dbm": r.rssi}
              for r in LOGS.head(400).itertuples()]
    assert c.post("/internal/v1/risk/score", json={"events": events}).status_code == 401
    s = c.post("/internal/v1/risk/score", headers={"X-Internal-Token": "t"}, json={"events": events}).json()
    assert s["events"] == 400 and len(s["scores"]) == 400
    a = c.post("/internal/v1/assistant/ask", headers={"X-Internal-Token": "t"},
               json={"question": "Why were people denied this week?", "role": "security", "events": events}).json()
    assert a["function"] == "denial_reasons" and a["grounded"]
    assert c.post("/internal/v1/assistant/ask", headers={"X-Internal-Token": "t"},
                  json={"question": "x", "role": "superuser"}).status_code == 422
