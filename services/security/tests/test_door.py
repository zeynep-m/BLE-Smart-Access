import base64
import uuid

from ce_security.config import DEV_MASTER_KEY
from ce_security.protocol import CredentialFields, DoorReason, derive_door_key, encode_credential
from conftest import DOOR, USER, request, uid


def issue(engine, door, user=USER):
    """Ask the policy engine for a credential against what the door advertises."""
    ad = door.advertisement()
    r = engine.check_access(request(challenge=ad["challenge"], user=user))
    assert r.decision == "ALLOW", r
    return base64.b64decode(r.credential)


def test_valid_credential_at_close_range_unlocks_the_door(engine, make_door):
    door = make_door()
    res = door.present(issue(engine, door), -50)
    assert res.ok and res.reason == DoorReason.OK and door.is_unlocked()
    assert res.user_id == USER and not res.offline
    rec = door.queue.peek()[-1]
    assert rec["event"] == "granted" and rec["reason"] == "OK" and rec["user_id"] == USER


def test_each_door_side_check_rejects_with_its_own_reason(engine, make_door):
    door = make_door()
    good = issue(engine, door)
    assert door.present(good[:-1], -50).reason == DoorReason.BAD_FORMAT
    assert door.present(good, -71).reason == DoorReason.TOO_FAR
    assert door.present(good, -70).reason == DoorReason.OK              # the threshold itself is accepted
    other = make_door(uid(102))
    assert other.present(issue(engine, door), -50).reason == DoorReason.WRONG_DOOR
    stale = encode_credential(CredentialFields(uuid.UUID(USER), uuid.UUID(DOOR), b"\x99" * 16, b"\x01" * 16, 0, 60),
                              derive_door_key(DEV_MASTER_KEY, DOOR))
    assert door.present(stale, -50).reason == DoorReason.STALE_CHALLENGE
    forged = bytearray(issue(engine, door))
    forged[5] ^= 1
    assert door.present(bytes(forged), -50).reason == DoorReason.BAD_SIGNATURE


def test_door_logs_never_contain_user_ids_it_could_not_authenticate(engine, make_door):
    door = make_door()
    forged = bytearray(issue(engine, door))
    forged[3] ^= 1
    door.present(bytes(forged), -50)
    door.present(issue(engine, door), -90)
    assert [r["user_id"] for r in door.queue.peek()] == [None, None]


def test_freshness_window_is_60_s_from_the_start_of_its_period_never_after(engine, make_door, sim_clock):
    door = make_door()
    creds = [issue(engine, door) for _ in range(3)]
    sim_clock.advance(59_999)
    door.last_sync_uptime = door.uptime_ms()
    assert door.present(creds[0], -50).ok
    sim_clock.advance(1)
    assert door.present(creds[1], -50).reason == DoorReason.STALE_CHALLENGE


def test_a_reboot_invalidates_every_credential_issued_before_it(engine, make_door, tmp_path):
    door = make_door(storage=tmp_path / "d")
    cred = issue(engine, door)
    rebooted = make_door(storage=tmp_path / "d")
    assert rebooted.boot_id == 2
    assert rebooted.present(cred, -50).reason == DoorReason.STALE_CHALLENGE


def test_locally_revoked_user_is_refused_even_with_a_valid_credential(engine, make_door):
    door = make_door()
    door.revoked = {USER}
    assert door.present(issue(engine, door), -50).reason == DoorReason.REVOKED


def test_fails_closed_when_one_challenge_window_sees_too_many_credentials(engine, make_door):
    door = make_door()
    results = [door.present(issue(engine, door, user=uid(1000 + i)), -50).reason for i in range(33)]
    assert results[:32] == [DoorReason.OK] * 32 and results[32] == DoorReason.RATE_LIMITED


def test_replay_suite_zero_successful_replays_in_50_cases(engine, make_door, sim_clock):
    """Section 7.2: replay within the window, after expiry, after rotation, at another door."""
    door, other = make_door(), make_door(uid(102))
    successes = 0
    for i in range(50):
        cred = issue(engine, door, user=uid(2000 + i))
        assert door.present(cred, -50).ok
        kind = i % 4
        if kind == 1:
            sim_clock.advance(20_000)              # after challenge rotation, still inside 60 s
        elif kind == 2:
            sim_clock.advance(61_000)              # after expiry
        door.last_sync_uptime = door.uptime_ms()
        other.last_sync_uptime = other.uptime_ms()
        target = other if kind == 3 else door
        successes += target.present(cred, -50).ok
    assert successes == 0


def test_offline_allow_mode_still_verifies_but_flags_every_event_for_review(engine, make_door, sim_clock):
    door = make_door(offline_mode="allow")
    door.last_sync_uptime = None                      # never synced since boot
    res = door.present(issue(engine, door), -50)
    assert res.ok and res.offline
    assert door.queue.peek()[-1]["offline"] is True


def test_offline_deny_mode_refuses_when_last_sync_is_too_old(engine, make_door, sim_clock):
    door = make_door(offline_mode="deny", max_sync_age_ms=600_000)
    cred = issue(engine, door)
    door.last_sync_uptime = door.uptime_ms() - 600_001
    res = door.present(cred, -50)
    assert res.reason == DoorReason.OFFLINE_NOT_ALLOWED and res.user_id == USER
    door.last_sync_uptime = door.uptime_ms()
    assert door.present(cred, -50).ok


def test_nan_rssi_is_too_far(engine, make_door):
    door = make_door()
    assert door.present(issue(engine, door), float("nan")).reason == DoorReason.TOO_FAR


def test_reason_codes_are_stable():
    assert {r.name: int(r) for r in DoorReason} == {
        "OK": 0, "BAD_FORMAT": 1, "TOO_FAR": 2, "WRONG_DOOR": 3, "STALE_CHALLENGE": 4, "BAD_SIGNATURE": 5,
        "REVOKED": 6, "REPLAYED": 7, "RATE_LIMITED": 8, "OFFLINE_NOT_ALLOWED": 9,
    }
