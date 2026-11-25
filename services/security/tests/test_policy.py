import base64
import hashlib
from datetime import datetime, timedelta, timezone

import pytest

from ce_security.policy import DoorContext, OutstandingCredential, UserContext, is_within_schedule
from ce_security.policy.schedule import ScheduleError, validate_schedule
from ce_security.protocol import decode_credential
from conftest import DEVICE, DOOR, USER, WEEKDAYS_8_20, WEEKDAYS_9_17, door_ctx, grant, request, uid


def test_simulation_starts_on_a_wednesday_at_10_in_istanbul(clock):
    from zoneinfo import ZoneInfo
    local = clock().astimezone(ZoneInfo("Europe/Istanbul"))
    assert (local.isoweekday(), local.hour) == (3, 10)


def test_valid_request_gets_a_door_bound_60_s_credential_and_an_issuance_row(engine, clock):
    r = engine.check_access(request(challenge="ab" * 16))
    assert (r.decision, r.reason) == ("ALLOW", "OK")
    cred = base64.b64decode(r.credential)
    f = decode_credential(cred)
    assert str(f.user_id) == USER and str(f.door_id) == DOOR and f.challenge == bytes.fromhex("ab" * 16)
    assert r.expires_at - clock() == timedelta(seconds=60)
    i = r.issuance
    assert i.credential_id == r.credential_id == str(f.credential_id)
    assert (i.user_id, i.door_id, i.device_id, i.policy_version, i.key_id) == (USER, DOOR, DEVICE, 4, "ce-door-key/v2")
    assert i.challenge_digest == hashlib.sha256(bytes.fromhex("ab" * 16)).hexdigest()
    assert r.matched_grant_id == uid(302)


@pytest.mark.parametrize("req, reason", [
    (dict(challenge="xyz"), "INVALID_REQUEST"),
    (dict(user="not-a-uuid"), "INVALID_REQUEST"),
    (dict(user_ctx=UserContext(user_id=uid(9), account_status="active")), "INVALID_REQUEST"),
    (dict(user_ctx=None), "USER_UNKNOWN"),
    (dict(user_ctx=UserContext(user_id=USER, account_status="disabled")), "USER_INACTIVE"),
    (dict(user_ctx=UserContext(user_id=USER, account_status="active", revoked=True)), "USER_REVOKED"),
    (dict(door_ctx=None), "DOOR_UNKNOWN"),
    (dict(door_ctx=door_ctx(door_status="maintenance")), "DOOR_DISABLED"),
    (dict(door_ctx=door_ctx(device_status="revoked")), "DOOR_DISABLED"),
    (dict(door_ctx=door_ctx(device_id=None)), "DOOR_DISABLED"),
    (dict(grants=[]), "NO_PERMISSION"),
    (dict(grants=[grant(status="revoked")]), "NO_PERMISSION"),
    (dict(grants=[grant(door=uid(102))]), "NO_PERMISSION"),
    (dict(grants=[grant(valid_until=datetime(2026, 9, 1, tzinfo=timezone.utc))]), "NO_PERMISSION"),
    (dict(grants=[grant(valid_from=datetime(2027, 1, 1, tzinfo=timezone.utc))]), "NO_PERMISSION"),
    (dict(grants=[grant({"days": [6, 7], "start": "08:00", "end": "20:00"})]), "OUTSIDE_SCHEDULE"),
    (dict(grants=[grant({"days": "weekdays"})]), "POLICY_INVALID"),
])
def test_every_deny_path_returns_its_own_reason(engine, req, reason):
    r = engine.check_access(request(**req))
    assert (r.decision, r.reason) == ("DENY", reason)
    assert r.credential is None and r.issuance is None


def test_null_schedule_is_malformed_not_unrestricted(engine):
    g = grant()
    g.schedule_rule = None
    assert engine.check_access(request(grants=[g])).reason == "POLICY_INVALID"


def test_outside_schedule_wins_over_policy_invalid_when_a_grant_is_well_formed(engine):
    r = engine.check_access(request(grants=[grant({"days": [6], "start": "08:00", "end": "09:00"}), grant({"x": 1}, n=901)]))
    assert r.reason == "OUTSIDE_SCHEDULE"


def test_missing_context_fields_are_refused_not_defaulted():
    import pydantic
    from ce_security.policy import CheckAccessRequest
    base = {"user_id": USER, "door_id": DOOR, "challenge": "00" * 16}
    bad_contexts = [
        {},                                                                                  # no keys at all
        {"user": None, "door": None, "grants": []},                                          # outstanding missing
        {"user": None, "door": {"door_id": DOOR, "device_id": DEVICE, "device_status": "active", "policy_version": 1},
         "grants": [], "outstanding_credential": None},                                     # door_status missing
        {"user": None, "door": None, "outstanding_credential": None,
         "grants": [{"grant_id": "g", "grant_status": "active", "valid_from": "2026-01-01T00:00:00Z",
                     "valid_until": None, "schedule_rule": {}}]},                            # grant door_id missing
        {"user": None, "door": None, "outstanding_credential": None,
         "grants": [{"grant_id": "g", "door_id": DOOR, "grant_status": "active", "valid_from": "2026-01-01T00:00:00",
                     "valid_until": None, "schedule_rule": {}}]},                            # naive time
    ]
    for ctx in bad_contexts:
        with pytest.raises(pydantic.ValidationError):
            CheckAccessRequest(**base, context=ctx)


def test_a_valid_grant_wins_over_a_malformed_one(engine):
    r = engine.check_access(request(grants=[grant({"bad": 1}, n=900), grant(WEEKDAYS_8_20)]))
    assert r.decision == "ALLOW" and r.matched_grant_id == uid(302)


def test_schema_default_empty_schedule_means_no_time_restriction(engine, clock):
    clock.at = datetime(2026, 10, 10, 23, 30, tzinfo=timezone.utc)   # Sunday 02:30 local
    assert engine.check_access(request(grants=[grant({})])).decision == "ALLOW"
    assert engine.check_access(request(grants=[grant({"always": True})])).decision == "ALLOW"


def test_student_window_9_to_17_weekdays_only(engine, clock):
    req = request(grants=[grant(WEEKDAYS_9_17)])
    for local_hour, day, expected in [(10, 7, "ALLOW"), (8, 7, "OUTSIDE_SCHEDULE"), (17, 7, "OUTSIDE_SCHEDULE"),
                                      (16, 7, "ALLOW"), (10, 10, "OUTSIDE_SCHEDULE")]:
        clock.at = datetime(2026, 10, day, local_hour - 3, 30 if local_hour == 16 else 0, tzinfo=timezone.utc)
        r = engine.check_access(req)
        assert (r.reason if r.decision == "DENY" else "ALLOW") == expected, (local_hour, day)


def test_one_outstanding_credential_per_user_until_it_expires(engine, clock):
    first = engine.check_access(request())
    out = OutstandingCredential(credential_id=first.credential_id, expires_at=first.expires_at)
    assert engine.check_access(request(outstanding=out)).reason == "OUTSTANDING_CREDENTIAL"
    clock.advance(59)
    assert engine.check_access(request(outstanding=out)).reason == "OUTSTANDING_CREDENTIAL"
    clock.advance(1)
    assert engine.check_access(request(outstanding=out)).decision == "ALLOW"


def test_open_question_oq1_second_door_within_60_s_is_refused_under_the_strict_rule(engine):
    first = engine.check_access(request())
    out = OutstandingCredential(credential_id=first.credential_id, expires_at=first.expires_at)
    second = engine.check_access(request(door=uid(102), door_ctx=door_ctx(door=uid(102)),
                                         grants=[grant(door=uid(102))], outstanding=out))
    assert second.reason == "OUTSTANDING_CREDENTIAL"


def test_every_credential_has_a_fresh_nonce(engine):
    ids = {engine.check_access(request()).credential_id for _ in range(50)}
    assert len(ids) == 50


def test_overnight_windows_and_24_00_end():
    ist = timezone(timedelta(hours=3))
    night = {"days": [5], "start": "22:00", "end": "06:00"}
    assert is_within_schedule(night, datetime(2026, 10, 9, 23, 0, tzinfo=ist))       # Fri 23:00
    assert is_within_schedule(night, datetime(2026, 10, 10, 5, 59, tzinfo=ist))      # Sat 05:59
    assert not is_within_schedule(night, datetime(2026, 10, 10, 6, 0, tzinfo=ist))
    assert not is_within_schedule(night, datetime(2026, 10, 8, 23, 0, tzinfo=ist))   # Thu
    late = {"days": [3], "start": "18:00", "end": "24:00"}
    assert is_within_schedule(late, datetime(2026, 10, 7, 23, 59, tzinfo=ist))
    multi = {"windows": [{"days": [1], "start": "08:00", "end": "09:00"}, {"days": [3], "start": "10:00", "end": "11:00"}]}
    assert is_within_schedule(multi, datetime(2026, 10, 7, 10, 30, tzinfo=ist))
    assert not is_within_schedule(multi, datetime(2026, 10, 7, 9, 30, tzinfo=ist))


@pytest.mark.parametrize("rule", [
    {"days": [1], "start": "8:00", "end": "20:00"},
    {"days": [0], "start": "08:00", "end": "20:00"},
    {"days": [1], "start": "08:00", "end": "08:00"},
    {"days": [1], "start": "08:00", "end": "25:00"},
    {"days": [1], "start": "08:00", "end": "20:00", "time_zone": "Mars/Base"},
    {"windows": []},
    "08:00-20:00",
])
def test_malformed_schedules_are_rejected(rule):
    with pytest.raises(ScheduleError):
        validate_schedule(rule)


def test_timezone_alias_and_default():
    validate_schedule({"days": [1], "start": "08:00", "end": "20:00", "timeZone": "Europe/Istanbul"})
    validate_schedule(WEEKDAYS_8_20)
