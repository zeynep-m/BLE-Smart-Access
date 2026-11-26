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
from ce_analytics.sources import FrameSource, from_access_logs, RestSource  # noqa: E402

LOGS = generate(days=7, seed=3)
USER = LOGS.user_id.dropna().iloc[0]           # some door events have no user (unverified credential)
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


def test_access_log_objects_convert_to_the_analytics_frame():
    rows = [{"id": "door-1-7", "occurredAt": None, "receivedAt": "2026-10-07T07:00:00Z", "userId": USER,
             "doorId": DOOR, "decision": "DENIED", "reasonCode": "TOO_FAR", "source": "device", "rssi": -81},
            {"id": "dec-3", "occurredAt": "2026-10-07T08:00:00Z", "receivedAt": "2026-10-07T08:00:01Z",
             "userId": USER, "doorId": DOOR, "decision": "GRANTED", "reasonCode": "OK", "source": "issuance",
             "rssi": None}]
    df = from_access_logs(rows)
    assert df.iloc[0].event == "DENIED" and df.iloc[0].reason == "TOO_FAR" and df.iloc[0].rssi == -81
    assert str(df.iloc[0].time) == "2026-10-07 07:00:00+00:00"      # occurredAt missing -> receivedAt
    assert pd.isna(df.iloc[1].rssi) and df.iloc[1].source == "issuance"


def test_rest_source_authenticates_and_follows_cursors():
    calls = []

    def fetch(method, url, headers, body):
        calls.append((method, url, headers.get("Authorization")))
        if url.endswith("/auth/service-token"):
            return {"accessToken": "tok", "expiresIn": 300}
        page2 = "cursor=c2" in url
        return {"data": [{"id": "dec-2" if page2 else "dec-1", "occurredAt": "2026-10-07T08:00:00Z",
                          "userId": USER, "doorId": DOOR, "decision": "GRANTED", "reasonCode": "OK"}],
                "page": {"nextCursor": None if page2 else "c2"}}

    df = RestSource("http://b", client_id="ce-risk", client_secret="s", fetch=fetch).records()
    assert list(df.event_id) == ["dec-1", "dec-2"]
    gets = [c for c in calls if c[0] == "GET"]
    assert len(gets) == 2 and all(c[2] == "Bearer tok" for c in gets) and "limit=200" in gets[0][1]
    assert sum(c[0] == "POST" for c in calls) == 1            # token fetched once, reused for page 2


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
    events = [{"id": r.event_id, "doorId": r.door_id, "userId": None if pd.isna(r.user_id) else r.user_id,
               "decision": r.event,
               "reasonCode": r.reason, "occurredAt": pd.Timestamp(r.time).isoformat(), "rssi": r.rssi}
              for r in LOGS.head(400).itertuples()]
    assert c.post("/internal/v1/risk/score", json={"events": events}).status_code == 401
    s = c.post("/internal/v1/risk/score", headers={"X-Internal-Token": "t"}, json={"events": events}).json()
    assert s["events"] == 400 and len(s["scores"]) == 400
    one = s["scores"][0]
    assert set(one) == {"logId", "score", "label", "topFactors", "scoredAt", "modelVersion"}
    assert one["label"] in {"normal", "suspicious", "anomalous"} and 0 <= one["score"] <= 1
    a = c.post("/internal/v1/assistant/ask", headers={"X-Internal-Token": "t"},
               json={"question": "Why were people denied this week?", "user": {"id": "test-user", "role": "security"}, "events": events}).json()
    assert a["functionsUsed"] == ["denial_reasons"] and a["grounded"] and a["conversationId"]
    assert c.post("/internal/v1/assistant/ask", headers={"X-Internal-Token": "t"},
                  json={"question": "x", "user": {"id": "test-user", "role": "superuser"}}).status_code == 422
