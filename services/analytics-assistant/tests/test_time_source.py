"""Door records queued across a power cut (AccessLog.timeSource = server_receipt, OQ-4): their time is
the upload time, so time-of-day and minute-window features must not use it (review of backend PR #50)."""
import sys
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ce_analytics.features import build_features  # noqa: E402
from ce_analytics.generate_logs import generate  # noqa: E402
from ce_analytics.model import RiskModel  # noqa: E402
from ce_analytics.sources import from_access_logs  # noqa: E402

LOGS = generate(days=21, seed=9)
LOGS["time_source"] = "device_uptime"
TIME_FACTORS = {"unusual time of day", "far from the user's usual hour", "outside the user's usual hours",
                "weekend activity", "burst of events within 2 minutes", "several doors within 2 minutes",
                "many denials within 10 minutes", "several doors within 10 minutes", "unusual gap since previous event",
                "outside usual hours on several days"}


def _habitual_user():
    """A user with a clear daily habit, and a time 12 hours away from it on the last day."""
    named = LOGS[LOGS.user_id.notna()]
    user = named.user_id.value_counts().index[0]
    mine = LOGS[LOGS.user_id == user]
    t = pd.to_datetime(mine["time"], utc=True).dt.tz_convert("Europe/Istanbul")
    usual = (t.dt.hour + t.dt.minute / 60).median()
    last = pd.to_datetime(LOGS["time"], utc=True).max()
    local = last.tz_convert("Europe/Istanbul").normalize() + pd.Timedelta(hours=(usual + 12) % 24)
    return user, mine.iloc[-1], local.tz_convert("UTC")


def _uploads(user, like, when, n, source):
    """n granted records of `user` at `like`'s door, all stamped `when` (one door upload)."""
    return pd.DataFrame([{**like.to_dict(), "event_id": f"evt-upload-{source}-{i}", "time": when, "user_id": user,
                          "event": "GRANTED", "reason": "OK", "time_source": source, "label": 0}
                         for i in range(n)])


def test_sources_keep_time_source():
    rows = [{"id": "evt-a", "occurredAt": "2026-11-25T08:00:00Z", "receivedAt": "2026-11-25T08:00:02Z",
             "decision": "GRANTED", "reasonCode": "OK", "timeSource": "server_receipt"},
            {"id": "evt-b", "occurredAt": "2026-11-25T08:00:00Z", "receivedAt": "2026-11-25T08:00:02Z",
             "decision": "GRANTED", "reasonCode": "OK"},
            {"id": "evt-c", "occurredAt": None, "receivedAt": "2026-11-25T08:00:02Z",
             "decision": "GRANTED", "reasonCode": "OK"}]
    assert list(from_access_logs(rows)["time_source"]) == ["server_receipt", "device_uptime", "server_receipt"]


def test_an_upload_time_is_not_an_unusual_hour_and_a_queue_is_not_a_burst():
    user, like, when = _habitual_user()
    exact = _uploads(user, like, when, 1, "device_uptime")
    queued = _uploads(user, like, when, 12, "server_receipt")
    f = build_features(pd.concat([exact, queued], ignore_index=True), history=LOGS)
    exact_f, queued_f = f.iloc[0], f.iloc[1:]
    assert exact_f.hours_outside_habit > 1 and exact_f.hour_deviation > 6, "12 h off the habit, with a real time"
    assert (queued_f.hours_outside_habit == 0).all() and (queued_f.hour_deviation == 0).all()
    assert (queued_f.events_2min == 1).all() and (queued_f.doors_2min == 1).all(), "one upload is not a burst"
    assert exact_f.events_2min == 1, "the queued records do not count in a real event's window"
    assert not f.isna().any().any()


def test_the_model_gives_no_time_factor_to_an_upload_time_record():
    user, like, when = _habitual_user()
    model = RiskModel().fit(LOGS)
    exact = model.score(_uploads(user, like, when, 1, "device_uptime"), history=LOGS).iloc[0]
    queued = model.score(_uploads(user, like, when, 12, "server_receipt"), history=LOGS)
    assert TIME_FACTORS & set(exact.top_factors), exact.top_factors
    for factors in queued.top_factors:
        assert not TIME_FACTORS & set(factors), factors
    assert queued.risk.max() < exact.risk
