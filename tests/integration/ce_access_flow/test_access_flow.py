"""End-to-end: phone -> backend -> CE security service (HTTP) -> credential ->
door -> background sync -> access_events. Run from the repository root:

    python -m pytest tests/integration/ce_access_flow
"""

import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from fake_backend import uid  # noqa: E402
from world import build_world  # noqa: E402


@pytest.fixture
def w(tmp_path):
    world = build_world(tmp_path)
    return world


def synced(w, n, **kw):
    d = w.door(n, **kw)
    assert d.sync(w.transport)["ok"]
    return d


def test_seed_member_opens_seed_door(w):
    door = synced(w, 101)
    r, res = w.phone(2).open(door, -55)
    assert r["decision"] == "GRANTED" and res.ok
    row = w.backend.db["credential_issuances"][-1]
    assert (row["user_id"], row["door_id"], row["device_id"], row["credential_status"]) == (uid(2), uid(101), uid(201), "issued")
    assert w.backend.calls[-1].path == "/internal/v1/access/check"


def test_backend_deny_paths(w):
    door = synced(w, 101)
    assert w.phone(2).request(synced(w, 102))["reasonCode"] == "NO_PERMISSION"
    assert w.phone(5).request(door)["reasonCode"] == "USER_INACTIVE"
    assert w.phone(99).request(door)["reasonCode"] == "USER_UNKNOWN"
    assert w.phone(1).request(w.door(103))["reasonCode"] == "DOOR_UNKNOWN"
    w.clock.set_wall(datetime(2026, 10, 7, 15, 30, tzinfo=timezone.utc))          # 18:30 local
    assert w.phone(4).request(door)["reasonCode"] == "OUTSIDE_SCHEDULE"
    assert w.phone(3).request(door)["decision"] == "GRANTED"                          # staff until 20:00


def test_one_outstanding_credential_then_expiry_marks_the_old_row(w):
    door = synced(w, 101)
    phone = w.phone(3)
    assert phone.request(door)["decision"] == "GRANTED"
    assert phone.request(door)["reasonCode"] == "OUTSTANDING_CREDENTIAL"
    w.clock.advance(60_000)
    assert phone.request(door)["decision"] == "GRANTED"
    statuses = [r["credential_status"] for r in w.backend.db["credential_issuances"] if r["user_id"] == uid(3)]
    assert statuses == ["expired", "issued"]


def test_replay_and_distance_are_enforced_by_the_door(w):
    door = synced(w, 101)
    r, first = w.phone(2).open(door, -50)
    assert first.ok
    assert w.phone(2).present(door, r["credential"]["blob"], -50).reason.name == "REPLAYED"
    w.clock.advance(61_000)
    r2 = w.phone(1).request(door)
    assert w.phone(1).present(door, r2["credential"]["blob"], -84).reason.name == "TOO_FAR"


def test_disabling_a_user_reaches_the_door_through_background_sync(w):
    door = synced(w, 101)
    phone = w.phone(3)
    cred = phone.request(door)["credential"]["blob"]
    w.backend.disable_user(uid(3))
    assert phone.request(door)["reasonCode"] in ("USER_INACTIVE", "OUTSTANDING_CREDENTIAL")
    assert door.sync(w.transport)["ok"]
    assert 3 in door.revoked and door.revocation_version == 2
    assert phone.present(door, cred, -50).reason.name == "REVOKED"


def test_offline_door_keeps_every_record_across_a_power_cut_and_flags_them(w):
    door = synced(w, 101)
    door.online = False
    for _ in range(3):
        w.clock.advance(61_000)
        assert w.phone(1).open(door, -50)[1].ok
    door = w.door(101)                                      # power cut, same flash
    door.online = False
    for _ in range(2):
        w.clock.advance(61_000)
        r, res = w.phone(1).open(door, -50)
        assert res.ok and res.offline                       # never synced since boot -> flagged
    door.online = True
    result = door.sync(w.transport)
    assert result["ok"] and result["uploaded"] == 5
    events = w.backend.db["access_events"]
    assert [e["device_sequence"] for e in events] == [1, 2, 3, 4, 5]
    assert [e["time_source"] for e in events] == ["server_receipt"] * 3 + ["device_uptime"] * 2
    assert [e["offline_review_required"] for e in events] == [False, False, False, True, True]
    assert door.sync(w.transport)["uploaded"] == 0           # nothing duplicated


def test_door_with_offline_mode_disabled_refuses_when_it_cannot_sync(w):
    door = w.door(101, offline_mode="disabled")                 # fresh boot, not synced yet
    r = w.phone(2).request(door)
    assert w.phone(2).present(door, r["credential"]["blob"], -50).reason.name == "OFFLINE_NOT_ALLOWED"
    assert door.sync(w.transport)["ok"]
    w.clock.advance(61_000)
    assert w.phone(2).open(door, -50)[1].ok


def test_granted_events_mark_the_issuance_consumed(w):
    door = synced(w, 101)
    r, res = w.phone(2).open(door, -50)
    door.sync(w.transport)
    row = next(x for x in w.backend.db["credential_issuances"] if x["credential_id"].replace('-', '') == r["credential"]["credentialId"])
    assert row["credential_status"] == "consumed" and row["consumed_at"]


def test_door_settings_changed_by_an_admin_reach_the_door_with_the_next_sync(w):
    door = synced(w, 101)
    assert (door.offline_mode, door.rssi_threshold_dbm) == ("enabled", -70)
    row = w.backend._one("doors", door_id=uid(101))
    row["offline_mode"], row["rssi_threshold"] = "disabled", -60           # PATCH /doors/{doorId}
    w.backend._device_for(uid(101))["policy_version"] += 1                  # the backend bumps the version
    assert door.sync(w.transport)["ok"]
    assert (door.offline_mode, door.rssi_threshold_dbm) == ("disabled", -60)
    r = w.phone(2).request(door)
    assert w.phone(2).present(door, r["credential"]["blob"], -65).reason.name == "TOO_FAR"
