"""Slow and stealthy attack scenarios (CE ML task 18) and the features that catch them."""
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ce_analytics.evaluate import evaluate_slow  # noqa: E402
from ce_analytics.features import FEATURES, build_features  # noqa: E402
from ce_analytics.generate_logs import SLOW_KINDS, UNVERIFIED, generate  # noqa: E402
from ce_analytics.model import FACTOR_TEXT, RiskModel  # noqa: E402

LOGS = generate(days=28, seed=5, slow=10, slow_start_day=14)
TIME = pd.to_datetime(LOGS["time"], utc=True).dt.tz_convert("Europe/Istanbul")
CAMPAIGNS = LOGS[LOGS.campaign != ""]


def test_door_logs_no_user_before_the_signature_is_checked():
    """Same rule as services/security/ce_security/sim/door.py."""
    unverified = LOGS.reason.isin(UNVERIFIED)
    assert unverified.any() and LOGS.loc[unverified, "user_id"].isna().all()
    assert LOGS.loc[~unverified, "user_id"].notna().all()


def test_every_kind_is_generated_as_multi_day_low_rate_campaigns():
    assert set(CAMPAIGNS.anomaly_type) == set(SLOW_KINDS)
    assert (CAMPAIGNS.label == 1).all()
    t = TIME[CAMPAIGNS.index]
    per_campaign_days = t.dt.normalize().groupby(CAMPAIGNS.campaign).nunique()
    assert per_campaign_days.min() >= 4                                   # spread over several days
    per_day = CAMPAIGNS.groupby([CAMPAIGNS.campaign, t.dt.date]).size()
    assert per_day.max() <= 2                                             # never a burst
    assert (t.dt.weekday < 5).all()                                       # blends into working days
    assert (t[CAMPAIGNS.anomaly_type != "time_drift"].dt.hour.between(8, 19)).all()   # ordinary hours
    assert (t[CAMPAIGNS.anomaly_type != "time_drift"].min() >= TIME.min().normalize() + pd.Timedelta(days=14))


def test_scenario_details_match_their_description():
    by = {k: CAMPAIGNS[CAMPAIGNS.anomaly_type == k] for k in SLOW_KINDS}
    assert by["slow_forgery"].user_id.isna().all() and by["slow_forgery"].reason.isin(UNVERIFIED).all()
    assert (by["slow_forgery"].groupby("campaign").door_id.nunique() == 1).all()
    assert (by["revoked_retry"].reason == "USER_REVOKED").all()
    assert (by["slow_probe"].reason == "NO_PERMISSION").all()
    assert (by["account_sharing"].event == "GRANTED").all()
    hours = TIME[by["time_drift"].index].dt.hour + TIME[by["time_drift"].index].dt.minute / 60
    for _, h in hours.groupby(by["time_drift"].campaign):
        assert h.is_monotonic_increasing and h.iloc[-1] - h.iloc[0] >= 1.5


def test_features_have_no_gaps_for_events_without_a_user():
    f = build_features(LOGS)
    assert list(f.columns) == FEATURES and len(f) == len(LOGS) and not f.isna().any().any()
    assert set(FEATURES) <= set(FACTOR_TEXT)
    forged = f[LOGS.anomaly_type == "slow_forgery"]
    # grouped by door, every attempt sees the others of the campaign (the first one only those after it)
    assert (forged.denials_7d >= 2).all() and forged.denials_7d.max() >= 4


def test_history_is_context_only_and_never_duplicated():
    split = TIME.min().normalize() + pd.Timedelta(days=21)
    past, batch = LOGS[TIME < split], LOGS[TIME >= split]
    batch = batch.set_axis(np.arange(len(batch)) * 7 + 3)                 # caller's own index is kept
    f = build_features(batch, history=pd.concat([past, LOGS.loc[TIME >= split].head(20)]))
    assert len(f) == len(batch) and (f.index == batch.index).all() and not f.isna().any().any()
    alone = build_features(batch)
    # weeks of history change habit-based features, not the event's own facts
    assert (f.is_denied == alone.is_denied).all() and (f.rssi == alone.rssi).all()


def test_model_scores_a_batch_against_its_training_window():
    split = TIME.min().normalize() + pd.Timedelta(days=21)
    m = RiskModel(n_estimators=100).fit(LOGS[TIME < split])
    assert len(m.history) and pd.to_datetime(m.history.time, utc=True).max() < split
    s = m.score(LOGS[TIME >= split])
    assert len(s) == (TIME >= split).sum() and s.risk.between(0, 1).all()
    only_forged = LOGS[LOGS.anomaly_type == "slow_forgery"]               # every row without a user
    assert not m.score(only_forged).risk.isna().any()


def test_slow_campaigns_are_noticed_without_more_false_alarms():
    """Regression guard on two held-out seeds (full numbers: python -m ce_analytics.evaluate)."""
    r = evaluate_slow(seeds=(100, 101), make_model=lambda: RiskModel(n_estimators=150))
    assert r["fpr"] <= 0.10
    assert r["slow_campaign_detection"] >= 0.7
    camp = r["campaigns_by_kind"]["mean"]
    assert camp["slow_probe"] == 1 and camp["slow_forgery"] == 1 and camp["revoked_retry"] >= 0.75


def test_sensitivity_analysis_compares_variants_at_the_same_false_positive_rate():
    from ce_analytics.sensitivity import days_to_notice, run_case
    base = run_case(seeds=(100,))
    no_rssi = run_case(seeds=(100,), drop_rssi=True)
    for r in (base, no_rssi):
        assert 0 <= r["campaigns_at_matched_fp"] <= 1 and 0 <= r["quick_at_matched_fp"] <= 1
    d = days_to_notice(base["_scored"])
    assert set(SLOW_KINDS) <= set(d) and all(v[1] <= v[5] for v in d.values())
    fewer = run_case(seeds=(100,), features=tuple(f for f in FEATURES if f != "rssi"))
    assert "rssi" not in fewer["_scored"].columns and fewer["false_positives"] <= 0.10
