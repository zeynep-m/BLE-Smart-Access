"""Risk-scoring job (ML task 16) against a fake backend that follows the SW answers:
service token (logs:read risk:write), GET /access-logs with from + cursor, POST /risk/scores."""
import json
import sys
import urllib.parse
from pathlib import Path

import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ce_analytics.generate_logs import generate  # noqa: E402
from ce_analytics.model import MODEL_VERSION, RiskModel, calibrate  # noqa: E402
from ce_analytics.real_logs import frame_to_access_logs  # noqa: E402
from ce_analytics.score_job import BATCH_SIZE, run  # noqa: E402
from ce_analytics.sources import PAGE_LIMIT, RestSource  # noqa: E402

LOGS = generate(days=21, seed=9)
ROWS = frame_to_access_logs(LOGS)
NOW = pd.Timestamp(ROWS[-1]["occurredAt"]) + pd.Timedelta(hours=1)


class FakeBackend:
    def __init__(self, rows, unknown=()):
        self.rows, self.unknown = list(rows), set(unknown)
        self.stored, self.posts, self.tokens = {}, [], 0

    def fetch(self, method, url, headers, body):
        u = urllib.parse.urlparse(url)
        q = dict(urllib.parse.parse_qsl(u.query))
        if u.path == "/api/v1/auth/service-token":
            self.tokens += 1
            assert json.loads(body)["clientId"] == "ce-risk"
            return {"accessToken": "tok", "tokenType": "Bearer", "expiresIn": 300, "scope": "logs:read risk:write"}
        assert headers["Authorization"] == "Bearer tok"
        if u.path == "/api/v1/access-logs" and method == "GET":
            since = pd.Timestamp(q["from"])
            rows = [r for r in self.rows if pd.Timestamp(r["occurredAt"]) >= since]
            start = int(q.get("cursor", 0))
            end = start + int(q["limit"])
            return {"data": rows[start:end], "page": {"nextCursor": str(end) if end < len(rows) else None}}
        if u.path == "/api/v1/risk/scores" and method == "POST":
            batch = json.loads(body)
            self.posts.append(batch)
            assert len(batch) <= BATCH_SIZE
            keys = [(s["logId"], s["modelVersion"]) for s in batch]
            assert len(keys) == len(set(keys)), "same (logId, modelVersion) twice: the backend answers 400"
            rejected = []
            for s in batch:
                assert 0 <= s["score"] <= 1 and s["label"] in {"normal", "suspicious", "anomalous"}
                assert s["modelVersion"] == MODEL_VERSION and s["scoredAt"].endswith("Z")
                if s["logId"] in self.unknown:
                    rejected.append({"logId": s["logId"], "reason": "unknown logId"})
                else:
                    self.stored[(s["logId"], s["modelVersion"])] = s
            return {"stored": len(batch) - len(rejected), "rejected": rejected}
        raise AssertionError(f"unexpected call {method} {url}")


def source(backend):
    return RestSource("http://backend", client_id="ce-risk", client_secret="s", fetch=backend.fetch)


def test_first_run_scores_the_window_and_second_run_only_what_is_new(tmp_path):
    state = tmp_path / "state.json"
    backend = FakeBackend(ROWS[:-5])
    r1 = run(source(backend), state, now=NOW)
    assert r1.new_events == r1.sent == len(ROWS) - 5 and len(backend.stored) == len(ROWS) - 5
    assert all(len(p) <= BATCH_SIZE for p in backend.posts) and len(backend.posts) > 1

    backend.rows = ROWS                                   # five records arrive, one of them late
    backend.posts.clear()
    r2 = run(source(backend), state, now=NOW)
    assert r2.new_events == r2.sent == 5 and sum(len(p) for p in backend.posts) == 5
    assert {s["logId"] for p in backend.posts for s in p} == {r["id"] for r in ROWS[-5:]}

    backend.posts.clear()
    r3 = run(source(backend), state, now=NOW)            # nothing new: nothing sent
    assert r3.new_events == 0 and backend.posts == []


def test_a_log_returned_on_two_pages_is_scored_and_sent_once(tmp_path):
    """Paging while new logs arrive can repeat a log on the next page. The backend
    rejects a batch with the same (logId, modelVersion) twice (400), so the job
    must send each log once, or it would fail on the same batch every run."""
    state = tmp_path / "state.json"
    rows = ROWS[:PAGE_LIMIT] + ROWS[PAGE_LIMIT - 1:]      # last log of page 1 comes again first on page 2
    backend = FakeBackend(rows)
    r = run(source(backend), state, now=NOW)
    sent = [s["logId"] for p in backend.posts for s in p]
    assert r.window_events == r.new_events == r.sent == len(ROWS)
    assert len(sent) == len(set(sent)) == len(ROWS)


def issuance(row, n, decision="GRANTED", reason="OK"):
    """The credential decision that came before a door event (SW-T13, PR #61)."""
    return {**row, "id": f"dec-{n}", "source": "issuance", "seq": None, "decision": decision, "reasonCode": reason}


def test_a_granted_credential_decision_and_its_door_event_are_scored_as_one_attempt(tmp_path):
    """After PR #61 GET /access-logs lists credential decisions next to door events. A granted
    decision and the door event it led to are one attempt: only the door event is scored. A denied
    decision never reaches the door, so it is the attempt and is scored."""
    state = tmp_path / "state.json"
    granted = [r for r in ROWS if r["decision"] == "GRANTED"][:20]
    extra = [issuance(r, i) for i, r in enumerate(granted)]
    extra += [issuance(ROWS[0], 100 + i, "DENIED", "NO_PERMISSION") for i in range(3)]
    backend = FakeBackend(sorted(ROWS + extra, key=lambda r: r["occurredAt"]))
    r = run(source(backend), state, now=NOW)
    sent = {s["logId"] for p in backend.posts for s in p}
    assert r.window_events == r.sent == len(ROWS) + 3
    assert {"dec-100", "dec-101", "dec-102"} <= sent
    assert not any(f"dec-{i}" in sent for i in range(20))


def test_records_without_an_access_time_are_neither_learned_from_nor_scored(tmp_path):
    """timeSource server_receipt (PR #50): written before the door's last reboot, so occurredAt is the
    upload time and all of them share it. Scoring them would read as a burst of accesses."""
    state = tmp_path / "state.json"
    upload = ROWS[-1]["occurredAt"]
    late = [{**r, "id": f"{r['id']}-old", "occurredAt": upload, "timeSource": "server_receipt"} for r in ROWS[:15]]
    backend = FakeBackend([{**r, "timeSource": "device_uptime"} for r in ROWS] + late)
    r = run(source(backend), state, now=NOW)
    sent = {s["logId"] for p in backend.posts for s in p}
    assert r.window_events == r.sent == len(ROWS) and r.not_modelled == 15
    assert not any(i.endswith("-old") for i in sent)


def test_unknown_log_ids_are_reported_and_not_retried(tmp_path):
    state = tmp_path / "state.json"
    unknown = {ROWS[3]["id"], ROWS[10]["id"]}
    backend = FakeBackend(ROWS, unknown=unknown)
    r = run(source(backend), state, now=NOW)
    assert set(r.rejected) == unknown and r.sent == len(ROWS) - 2
    backend.posts.clear()
    assert run(source(backend), state, now=NOW).new_events == 0 and backend.posts == []


def test_a_failed_post_keeps_the_events_for_the_next_run(tmp_path):
    state = tmp_path / "state.json"
    backend = FakeBackend(ROWS)
    calls = {"n": 0}
    real = backend.fetch

    def flaky(method, url, headers, body):
        if url.endswith("/risk/scores"):
            calls["n"] += 1
            if calls["n"] == 2:
                raise OSError("backend down")
        return real(method, url, headers, body)

    with pytest.raises(OSError):
        run(RestSource("http://backend", client_id="ce-risk", client_secret="s", fetch=flaky), state, now=NOW)
    saved = json.loads(state.read_text())["scored"]
    assert len(saved) == BATCH_SIZE                      # the first batch is remembered, nothing more
    r = run(source(backend), state, now=NOW)
    assert r.new_events == len(ROWS) - BATCH_SIZE


def test_dry_run_sends_nothing_and_saves_nothing(tmp_path):
    backend = FakeBackend(ROWS)
    r = run(source(backend), tmp_path / "s.json", now=NOW, dry_run=True)
    assert backend.posts == [] and not (tmp_path / "s.json").exists()
    assert len(r.scores) == len(ROWS) and {"logId", "score", "label", "topFactors", "scoredAt", "modelVersion"} \
        == set(r.scores[0])


def test_too_little_data_is_skipped(tmp_path):
    backend = FakeBackend(ROWS[:50])
    r = run(source(backend), tmp_path / "s.json", now=NOW)
    assert r.skipped_reason and backend.posts == []


def test_a_new_model_version_rescores_everything(tmp_path):
    state = tmp_path / "state.json"
    state.write_text(json.dumps({"modelVersion": "iforest-0", "scored": {r["id"]: NOW.isoformat() for r in ROWS}}))
    assert run(source(FakeBackend(ROWS)), state, now=NOW).new_events == len(ROWS)


def test_risk_scale_is_fixed_at_training_time():
    """The same event gets the same risk alone or in a batch; risk >= 0.5 is the forest's flag."""
    t = pd.to_datetime(LOGS["time"], utc=True)
    split = t.min().normalize() + pd.Timedelta(days=14)
    m = RiskModel(n_estimators=100).fit(LOGS[t < split])
    test = LOGS[t >= split]
    whole = m.score(test, history=LOGS)
    alone = m.score(test.iloc[[40]], history=LOGS)
    assert alone.risk.iloc[0] == pytest.approx(whole.risk.loc[test.index[40]], abs=1e-9)
    assert ((whole.risk >= 0.5) == whole.flagged).mean() > 0.99
    assert (whole.risk_label != "normal").equals(whole.flagged)
    med, thr, top = m.anchors
    assert calibrate(pd.Series([med, thr, top]).to_numpy(), m.anchors).round(6).tolist() == [0.0, 0.5, 0.8]
