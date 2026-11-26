"""Backend proxy contract: request carries user {id, role}, data is a list of rows."""
from fastapi.testclient import TestClient

from ce_analytics.api import create_app, to_rows
from ce_analytics.assistant import KeywordRouter
from ce_analytics.generate_logs import generate
from ce_analytics.sources import FrameSource

HEADERS = {"X-Internal-Token": "t"}


def client():
    return TestClient(create_app(internal_token="t", source=FrameSource(generate()), router=KeywordRouter()))


def test_user_object_is_accepted_and_data_is_a_list():
    r = client().post("/internal/v1/assistant/ask", headers=HEADERS, json={
        "question": "How many denied attempts in the last 24 hours?",
        "conversationId": "c1", "user": {"id": "u-1", "role": "admin"}})
    assert r.status_code == 200
    body = r.json()
    assert body["conversationId"] == "c1"
    assert isinstance(body["data"], list)


def test_flat_role_without_user_is_rejected():
    r = client().post("/internal/v1/assistant/ask", headers=HEADERS,
                      json={"question": "How many denied attempts?", "role": "admin"})
    assert r.status_code == 422


def test_unknown_role_is_rejected():
    r = client().post("/internal/v1/assistant/ask", headers=HEADERS,
                      json={"question": "How many denied attempts?", "user": {"id": "u-1", "role": "student"}})
    assert r.status_code == 422


def test_missing_token_is_401():
    r = client().post("/internal/v1/assistant/ask",
                      json={"question": "x", "user": {"id": "u-1", "role": "admin"}})
    assert r.status_code == 401


def test_to_rows_shapes():
    assert to_rows("busiest_doors", {"hours": 24, "doors": [{"door_id": "D1", "attempts": 3}]}) == \
        [{"door_id": "D1", "attempts": 3}]
    assert to_rows("denial_reasons", {"hours": 24, "reasons": {"EXPIRED": 2}}) == [{"reason": "EXPIRED", "count": 2}]
    assert to_rows("count_events", {"hours": 24, "door_id": None, "granted": 5, "denied": 1}) == \
        [{"hours": 24, "door_id": None, "granted": 5, "denied": 1}]
    assert to_rows(None, None) == []


def test_new_conversation_id_is_a_standard_uuid():
    import uuid
    r = client().post("/internal/v1/assistant/ask", headers=HEADERS,
                      json={"question": "How many denied attempts?", "user": {"id": "u-1", "role": "admin"}}).json()
    assert str(uuid.UUID(r["conversationId"])) == r["conversationId"]       # with dashes


def test_question_limit_matches_contract():
    ok = client().post("/internal/v1/assistant/ask", headers=HEADERS,
                       json={"question": "x" * 1000, "user": {"id": "u-1", "role": "admin"}})
    too_long = client().post("/internal/v1/assistant/ask", headers=HEADERS,
                             json={"question": "x" * 1001, "user": {"id": "u-1", "role": "admin"}})
    assert ok.status_code == 200 and too_long.status_code == 422


def test_assistant_reads_logs_as_ce_assistant(monkeypatch):
    import ce_analytics.api as api
    seen = {}

    class FakeRest:
        def __init__(self, url, token, client_id, client_secret):
            seen["client_id"] = client_id
            raise RuntimeError("stop")

    monkeypatch.setenv("CE_BACKEND_URL", "http://backend")
    monkeypatch.delenv("CE_CLIENT_ID", raising=False)
    monkeypatch.setattr(api, "RestSource", FakeRest)
    c = TestClient(api.create_app(internal_token="t", router=KeywordRouter()), raise_server_exceptions=False)
    c.post("/internal/v1/assistant/ask", headers=HEADERS,
           json={"question": "How many denied attempts?", "user": {"id": "u-1", "role": "admin"}})
    assert seen["client_id"] == "ce-assistant"
