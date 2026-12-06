"""Per-door alarm share (team decision, 5 Dec: keep 0.05, let a sensitive door use 0.08)."""
import sys
from pathlib import Path

import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ce_analytics.generate_logs import generate  # noqa: E402
from ce_analytics.model import RiskModel  # noqa: E402
from ce_analytics.score_job import alarm_settings  # noqa: E402

LOGS = generate(days=21, seed=9)
t = pd.to_datetime(LOGS["time"], utc=True)
TRAIN, TEST = LOGS[t < t.max() - pd.Timedelta(days=7)], LOGS[t >= t.max() - pd.Timedelta(days=7)]
MODEL = RiskModel().fit(TRAIN)
BUSY = TEST["door_id"].value_counts().index[0]


def test_without_a_door_setting_nothing_changes():
    a, b = MODEL.score(TEST), MODEL.score(TEST, door_alarm_share={})
    pd.testing.assert_frame_equal(a, b)


def test_a_sensitive_door_raises_more_alarms_and_only_that_door_changes():
    base = MODEL.score(TEST)
    more = MODEL.score(TEST, door_alarm_share={BUSY: 0.08})
    at = TEST.loc[base.index, "door_id"].astype(str).to_numpy() == str(BUSY)
    assert more.flagged[at].sum() >= base.flagged[at].sum() + 1 and (more.flagged[at] >= base.flagged[at]).all()
    pd.testing.assert_frame_equal(base[~at], more[~at])
    # risk >= 0.5 still means flagged, also at the sensitive door
    assert ((more.risk >= 0.5) == more.flagged).mean() > 0.99


def test_settings_come_from_the_environment_and_bad_values_stop_the_job():
    assert alarm_settings({}) == (0.05, {})
    assert alarm_settings({"CE_DOOR_ALARM_SHARE": '{"door-1": 0.08}'}) == (0.05, {"door-1": 0.08})
    for bad in ({"CE_ALARM_SHARE": "0.7"}, {"CE_DOOR_ALARM_SHARE": '{"door-1": 0}'}, {"CE_DOOR_ALARM_SHARE": "[0.08]"}):
        with pytest.raises(ValueError):
            alarm_settings(bad)
