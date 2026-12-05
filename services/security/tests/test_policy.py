import base64
import hashlib
from datetime import datetime, timedelta, timezone

import pytest

from ce_security.policy import DoorContext, OutstandingCredential, UserContext, is_within_schedule
from ce_security.policy.schedule import ScheduleError, validate_schedule
from ce_security.protocol import decode_credential
from conftest import (CHALLENGE_B64, DEVICE, DOOR, DOOR2, DOOR2_BLE, DOOR_BLE, USER, USER_BLE, WEEKDAYS_8_20,
                      WEEKDAYS_9_17, door_ctx, grant, request, uid)


def b64url_decode(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def test_simulation_starts_on_a_wednesday_at_10_in_istanbul(clock):
    from zoneinfo import ZoneInfo
    local = clock().astimezone(ZoneInfo("Europe/Istanbul"))
    assert (local.isoweekday(), local.hour) == (3, 10)


def test_valid_request_gets_a_door_bound_60_s_credential_and_an_issuance_row(engine, clock):
    r = engine.check_access(request(challenge="q80PUnFfVXeyoxbvlIHk6Q"))
    assert (r.decision, r.reason_code) == ("GRANTED", "OK")
    c = r.credential
    cred = b64url_decode(c.blob)
    assert len(cred) == 80 and len(c.blob) == 107                       # API: pattern ^[A-Za-z0-9_-]{107}$
    f = decode_credential(cred)
    assert (f.user_ble_id, f.door_ble_id) == (USER_BLE, DOOR_BLE)
    assert f.challenge == b64url_decode("q80PUnFfVXeyoxbvlIHk6Q")
    assert c.expires_at - clock() == timedelta(seconds=60) and c.issued_at == clock()
    assert c.credential_id == f.credential_id and len(c.credential_id) == 32 and c.door_id == DOOR
    i = r.issuance
    assert i.credential_id.replace("-", "") == c.credential_id          # same 16 bytes, as the UUID column
    assert (i.user_id, i.door_id, i.device_id, i.policy_version, i.key_id) == (USER, DOOR, DEVICE, 4, "ce-door-key/v1")
    assert i.challenge_digest == hashlib.sha256(f.challenge).hexdigest()
    assert r.matched_grant_id == uid(302)


@pytest.mark.parametrize("req, reason", [
    (dict(challenge="xyz"), "INVALID_REQUEST"),
    (dict(challenge="0" * 32), "INVALID_REQUEST"),                       # hex is not the API format
    (dict(challenge=CHALLENGE_B64 + "="), "INVALID_REQUEST"),
    (dict(user="not-a-uuid"), "INVALID_REQUEST"),
    (dict(user_ctx=UserContext(user_id=uid(9), ble_id=9, account_status="active")), "INVALID_REQUEST"),
    (dict(user_ctx=None), "USER_UNKNOWN"),
    (dict(user_ctx=UserContext(user_id=USER, ble_id=USER_BLE, account_status="disabled")), "USER_INACTIVE"),
    (dict(user_ctx=UserContext(user_id=USER, ble_id=USER_BLE, account_status="active", revoked=True)), "USER_REVOKED"),
    (dict(door_ctx=None), "DOOR_UNKNOWN"),
    (dict(door_ctx=door_ctx(door_status="maintenance")), "DOOR_UNKNOWN"),
    (dict(door_ctx=door_ctx(door_status="disabled")), "DOOR_UNKNOWN"),
    (dict(door_ctx=door_ctx(device_status="revoked")), "DOOR_UNKNOWN"),
    (dict(door_ctx=door_ctx(device_id=None)), "DOOR_UNKNOWN"),
    (dict(grants=[]), "NO_PERMISSION"),
    (dict(grants=[grant(status="revoked")]), "NO_PERMISSION"),
    (dict(grants=[grant(door=DOOR2)]), "NO_PERMISSION"),
    (dict(grants=[grant(valid_until=datetime(2026, 9, 1, tzinfo=timezone.utc))]), "NO_PERMISSION"),
    (dict(grants=[grant(valid_from=datetime(2027, 1, 1, tzinfo=timezone.utc))]), "NO_PERMISSION"),
    (dict(grants=[grant({"days": ["SAT", "SUN"], "startTime": "08:00", "endTime": "20:00"})]), "OUTSIDE_SCHEDULE"),
    (dict(grants=[grant({"days": "weekdays"})]), "NO_PERMISSION"),       # malformed: fail closed
    (dict(user_ble=0), "INVALID_REQUEST"),
    (dict(door_ble=2**32), "INVALID_REQUEST"),
])
def test_every_deny_path_returns_its_own_reason(engine, req, reason):
    r = engine.check_access(request(**req))
    assert (r.decision, r.reason_code) == ("DENIED", reason)
    assert r.credential is None and r.issuance is None


def test_disabled_door_and_malformed_schedule_explain_themselves_in_detail(engine):
    assert "door_status=maintenance" in engine.check_access(request(door_ctx=door_ctx(door_status="maintenance"))).detail
    assert "malformed schedule" in engine.check_access(request(grants=[grant({"days": "weekdays"})])).detail


def test_every_reason_code_is_in_the_api_contract():
    """ReasonCode enum of contracts/api/openapi.yaml (0.3.2) plus the one proposed addition."""
    from ce_security.protocol import DoorReason
    from ce_security.protocol.reasons import PolicyReason
    contract = {"OK", "INVALID_REQUEST", "USER_UNKNOWN", "USER_INACTIVE", "USER_REVOKED", "DOOR_UNKNOWN",
                "NO_PERMISSION", "OUTSIDE_SCHEDULE", "OUTSTANDING_CREDENTIAL", "BAD_FORMAT", "TOO_FAR", "WRONG_DOOR",
                "STALE_CHALLENGE", "BAD_SIGNATURE", "REVOKED", "REPLAYED", "RATE_LIMITED"}
    ours = {r.value for r in PolicyReason} | {r.name for r in DoorReason}
    assert ours - contract == {"OFFLINE_NOT_ALLOWED"}      # docs/architecture/ce-contract-proposals.md


def test_null_schedule_is_malformed_not_unrestricted(engine):
    g = grant()
    g.schedule_rule = None
    assert engine.check_access(request(grants=[g])).reason_code == "NO_PERMISSION"


def test_outside_schedule_wins_over_malformed_when_a_grant_is_well_formed(engine):
    r = engine.check_access(request(grants=[
        grant({"days": ["SAT"], "startTime": "08:00", "endTime": "09:00"}), grant({"x": 1}, n=901)]))
    assert r.reason_code == "OUTSIDE_SCHEDULE"


def test_missing_context_fields_are_refused_not_defaulted():
    import pydantic
    from ce_security.policy import CheckAccessRequest
    base = {"user_id": USER, "door_id": DOOR, "device_challenge": CHALLENGE_B64}
    door_ok = {"door_id": DOOR, "ble_id": 1, "door_status": "active", "device_id": DEVICE,
               "device_status": "active", "policy_version": 1}
    bad_contexts = [
        {},                                                                                  # no keys at all
        {"user": None, "door": None, "grants": []},                                          # outstanding missing
        {"user": None, "door": {k: v for k, v in door_ok.items() if k != "door_status"},
         "grants": [], "outstanding_credential": None},                                      # door_status missing
        {"user": None, "door": {k: v for k, v in door_ok.items() if k != "ble_id"},
         "grants": [], "outstanding_credential": None},                                      # ble_id missing
        {"user": {"user_id": USER, "account_status": "active"}, "door": None, "grants": [],
         "outstanding_credential": None},                                                    # user ble_id missing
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
    assert r.decision == "GRANTED" and r.matched_grant_id == uid(302)


def test_schema_default_empty_schedule_means_no_time_restriction(engine, clock):
    clock.at = datetime(2026, 10, 10, 23, 30, tzinfo=timezone.utc)   # Sunday 02:30 local
    assert engine.check_access(request(grants=[grant({})])).decision == "GRANTED"


def test_student_window_9_to_17_weekdays_only(engine, clock):
    req = request(grants=[grant(WEEKDAYS_9_17)])
    for local_hour, day, expected in [(10, 7, "GRANTED"), (8, 7, "OUTSIDE_SCHEDULE"), (17, 7, "OUTSIDE_SCHEDULE"),
                                      (16, 7, "GRANTED"), (10, 10, "OUTSIDE_SCHEDULE")]:
        clock.at = datetime(2026, 10, day, local_hour - 3, 30 if local_hour == 16 else 0, tzinfo=timezone.utc)
        r = engine.check_access(req)
        assert (r.reason_code if r.decision == "DENIED" else "GRANTED") == expected, (local_hour, day)


def test_one_outstanding_credential_per_user_until_it_expires(engine, clock):
    first = engine.check_access(request())
    out = OutstandingCredential(credential_id=first.credential.credential_id, expires_at=first.credential.expires_at)
    assert engine.check_access(request(outstanding=out)).reason_code == "OUTSTANDING_CREDENTIAL"
    clock.advance(59)
    assert engine.check_access(request(outstanding=out)).reason_code == "OUTSTANDING_CREDENTIAL"
    clock.advance(1)
    assert engine.check_access(request(outstanding=out)).decision == "GRANTED"


def test_open_question_oq1_second_door_within_60_s_is_refused_under_the_strict_rule(engine):
    first = engine.check_access(request())
    out = OutstandingCredential(credential_id=first.credential.credential_id, expires_at=first.credential.expires_at)
    second = engine.check_access(request(door=DOOR2, door_ble=DOOR2_BLE, door_ctx=door_ctx(door=DOOR2, ble_id=DOOR2_BLE),
                                         grants=[grant(door=DOOR2)], outstanding=out))
    assert second.reason_code == "OUTSTANDING_CREDENTIAL"


def test_every_credential_has_a_fresh_nonce(engine):
    ids = {engine.check_access(request()).credential.credential_id for _ in range(50)}
    assert len(ids) == 50


def test_overnight_windows_and_midnight_end():
    ist = timezone(timedelta(hours=3))
    night = {"days": ["FRI"], "startTime": "22:00", "endTime": "06:00"}
    assert is_within_schedule(night, datetime(2026, 10, 9, 23, 0, tzinfo=ist))       # Fri 23:00
    assert is_within_schedule(night, datetime(2026, 10, 10, 5, 59, tzinfo=ist))      # Sat 05:59
    assert not is_within_schedule(night, datetime(2026, 10, 10, 6, 0, tzinfo=ist))
    assert not is_within_schedule(night, datetime(2026, 10, 8, 23, 0, tzinfo=ist))   # Thu
    late = {"days": ["WED"], "startTime": "18:00", "endTime": "00:00"}               # until midnight
    assert is_within_schedule(late, datetime(2026, 10, 7, 23, 59, tzinfo=ist))
    assert not is_within_schedule(late, datetime(2026, 10, 8, 0, 0, tzinfo=ist))


@pytest.mark.parametrize("rule", [
    {"days": ["MON"], "startTime": "8:00", "endTime": "20:00"},
    {"days": ["MONDAY"], "startTime": "08:00", "endTime": "20:00"},
    {"days": [1], "startTime": "08:00", "endTime": "20:00"},                         # the old ISO-number format
    {"days": ["MON", "MON"], "startTime": "08:00", "endTime": "20:00"},
    {"days": [], "startTime": "08:00", "endTime": "20:00"},
    {"days": ["MON"], "startTime": "08:00", "endTime": "08:00"},
    {"days": ["MON"], "startTime": "08:00", "endTime": "24:00"},
    {"days": ["MON"], "start": "08:00", "end": "20:00"},                             # old field names
    {"days": ["MON"], "startTime": "08:00", "endTime": "20:00", "timezone": "Mars/Base"},
    {"days": ["MON"], "startTime": "08:00", "endTime": "20:00", "extra": 1},
    {"windows": []},
    "08:00-20:00",
])
def test_malformed_schedules_are_rejected(rule):
    with pytest.raises(ScheduleError):
        validate_schedule(rule)


def test_valid_schedules_and_default_timezone():
    validate_schedule({"days": ["MON"], "startTime": "08:00", "endTime": "20:00"})
    validate_schedule(WEEKDAYS_8_20)
    validate_schedule({})
