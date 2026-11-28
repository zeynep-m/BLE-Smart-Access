"""The assistant reads the risk scores the backend stored (AccessLog.riskScore).

score_job writes scores to the backend in a separate process, so the assistant
service never has them in memory; it must take them from the logs it reads.
"""
import sys
from pathlib import Path

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ce_analytics.api import create_app  # noqa: E402
from ce_analytics.sources import RestSource, risk_from_access_logs  # noqa: E402

DOOR = "00000000-0000-4000-8000-000000000101"
USER = "00000000-0000-4000-8000-000000000002"


def log(n, score, **kw):
    return {"id": f"door-1-{n}", "occurredAt": f"2026-10-07T08:{n:02d}:00Z", "userId": USER, "doorId": DOOR,
            "decision": "DENIED", "reasonCode": "NO_PERMISSION", "rssi": -60, "riskScore": score, **kw}


ROWS = [log(1, 0.12), log(2, 0.93), log(3, 0.55), log(4, None), log(5, 0.71)]


class Backend:
    def __init__(self, rows):
        self.rows, self.gets = rows, 0

    def fetch(self, method, url, headers, body):
        if url.endswith("/auth/service-token"):
            return {"accessToken": "tok", "expiresIn": 300}
        self.gets += 1
        return {"data": self.rows, "page": {"nextCursor": None}}


def test_risk_scores_convert_with_the_model_labels_and_bad_values_are_skipped():
    rows = ROWS + [log(6, 1.5), log(7, "x"), log(8, True), log(9, 0.9, occurredAt=None)]
    risk = risk_from_access_logs(rows)
    assert list(risk.event_id) == ["door-1-1", "door-1-2", "door-1-3", "door-1-5"]
    assert list(risk.risk_label) == ["normal", "anomalous", "suspicious", "suspicious"]
    assert list(risk.flagged) == [False, True, True, True]
    assert risk_from_access_logs([log(1, None)]) is None and risk_from_access_logs([]) is None


def test_assistant_lists_the_stored_scores_from_a_single_fetch():
    backend = Backend(ROWS)
    src = RestSource("http://backend", client_id="ce-assistant", client_secret="s", fetch=backend.fetch)
    c = TestClient(create_app(internal_token="t", source=src))
    a = c.post("/internal/v1/assistant/ask", headers={"X-Internal-Token": "t"},
               json={"question": "Show me suspicious events", "user": {"id": "test-user", "role": "admin"}}).json()
    assert a["functionsUsed"] == ["top_risky_events"]
    events = a["data"]
    assert [e["event_id"] for e in events] == ["door-1-2", "door-1-5", "door-1-3", "door-1-1"]
    assert events[0]["risk"] == 0.93
    assert backend.gets == 1                          # risk and records came from one fetch


def test_without_stored_scores_a_risk_table_set_by_the_caller_is_kept():
    backend = Backend([log(1, None), log(2, None)])
    src = RestSource("http://backend", token="tok", fetch=backend.fetch)
    assert src.risk is None
    mine = risk_from_access_logs([log(1, 0.6)])
    src.risk = mine
    assert len(src.records()) == 2 and src.risk is mine
    assert backend.gets == 1


def test_score_job_style_use_fetches_fresh_logs_every_time():
    backend = Backend(ROWS)
    src = RestSource("http://backend", token="tok", fetch=backend.fetch)
    src.records()
    src.records()
    assert backend.gets == 2
