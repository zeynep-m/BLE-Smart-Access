"""Checking and evaluating exported AccessLog data (ML task 17)."""
import json
import sys
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ce_analytics.generate_logs import generate  # noqa: E402
from ce_analytics.real_logs import check, evaluate, frame_to_access_logs, load_export  # noqa: E402
from ce_analytics.sources import from_access_logs  # noqa: E402

LOGS = generate(days=21, seed=12, slow=5, slow_start_day=14)
ROWS = frame_to_access_logs(LOGS)


def test_synthetic_logs_survive_the_trip_through_the_backend_format():
    back = from_access_logs(ROWS)
    assert len(back) == len(LOGS)
    assert (back["event"].to_numpy() == LOGS["event"].to_numpy()).all()
    assert back["user_id"].isna().sum() == LOGS["user_id"].isna().sum()
    assert ROWS[0]["id"].startswith("evt-") and len({r["id"] for r in ROWS}) == len(ROWS) and ROWS[0]["decision"] in {"GRANTED", "DENIED"}


def test_json_page_and_csv_load_the_same(tmp_path):
    (tmp_path / "a.json").write_text(json.dumps({"data": ROWS, "page": {"nextCursor": None}}))
    pd.DataFrame(ROWS).to_csv(tmp_path / "a.csv", index=False)
    a, b = load_export(tmp_path / "a.json"), load_export(tmp_path / "a.csv")
    assert len(a) == len(b) == len(ROWS)
    fa, fb = from_access_logs(a), from_access_logs(b)
    assert (fa["event_id"] == fb["event_id"]).all() and (fa["rssi"].fillna(0) == fb["rssi"].fillna(0)).all()
    assert fb["user_id"].isna().sum() == fa["user_id"].isna().sum()


def test_a_clean_export_has_no_problems():
    c = check(ROWS)
    assert c["problems"] == [] and c["users"] > 50 and any("labels present" in n for n in c["notes"])


def test_the_check_catches_what_would_mislead_the_model():
    bad = [dict(r, reasonCode="ACCESS_GRANTED" if r["decision"] == "GRANTED" else "NO_ACTIVE_GRANT", rssi=None)
           for r in ROWS]
    c = check(bad)
    assert any("ACCESS_GRANTED" in p for p in c["problems"])
    assert any("RSSI missing" in n for n in c["notes"])
    assert any("decision" in p for p in check([dict(r, decision="OPENED") for r in ROWS[:50]])["problems"])
    assert any("duplicate" in p for p in check(ROWS[:30] + ROWS[:30])["problems"])
    assert any("days of data" in p for p in check(ROWS[:200])["problems"])
    assert check([])["problems"]


def test_evaluation_reports_metrics_with_labels_and_a_list_without():
    e = evaluate(ROWS)
    assert e["test_events"] > 0 and e["attack_events"] > 0
    assert 0 <= e["detection"] <= 1 and e["false_positives"] <= 0.10
    assert set(e["by_scenario"]) & {"slow_probe", "account_sharing", "revoked_retry", "slow_forgery", "time_drift"}
    unlabelled = [{k: v for k, v in r.items() if k not in ("label", "scenario")} for r in ROWS]
    e2 = evaluate(unlabelled)
    assert "detection" not in e2 and len(e2["most_unusual"]) == 15
    assert e2["most_unusual"][0]["risk"] >= e2["most_unusual"][-1]["risk"]


def test_granted_credential_decisions_are_left_out_of_the_evaluation():
    """After PR #61 an export holds a credential decision (source issuance) before each door event.
    The granted ones are left out, so the evaluation sees one row per attempt."""
    granted = [r for r in ROWS if r["decision"] == "GRANTED"][:30]
    rows = ROWS + [{**r, "id": f"dec-{i}", "source": "issuance", "seq": None} for i, r in enumerate(granted)]
    assert any("30 granted credential decisions" in n for n in check(rows)["notes"])
    with_dec, without = evaluate(rows), evaluate(ROWS)
    assert with_dec["train_events"] + with_dec["test_events"] == without["train_events"] + without["test_events"]


def test_records_without_an_access_time_are_noted_and_left_out():
    late = [{**r, "id": f"{r['id']}-old", "timeSource": "server_receipt"} for r in ROWS[:12]]
    assert any("12 records have timeSource server_receipt" in n for n in check(ROWS + late)["notes"])
    a, b = evaluate(ROWS + late), evaluate(ROWS)
    assert a["train_events"] + a["test_events"] == b["train_events"] + b["test_events"]
