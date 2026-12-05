"""Man-in-the-middle tests (CE-T21, report Section 7.2 and WBS).

An attacker sits on one of the two links the door uses and can read, change,
delay, drop, redirect or re-send any message:

  * BLE between the phone and the door (the 80-byte credential), and
  * Wi-Fi between the door and the backend (revocation lists, log batches, acks).

The door has the only key that matters (its derived door key); the attacker has
none. Everything runs on the door simulator, which mirrors the ESP32-C3 checks,
so these tests do not depend on the real backend or hardware. Repeat the BLE part
on hardware in CE-T21. Scenarios and results: docs/architecture/ce-mitm-tests.md.
"""

import json

import pytest

from ce_security.protocol import DoorReason
from ce_security.protocol.constants import CREDENTIAL_LEN, OFF_TAG, OFF_USER
from ce_security.sync import verify_log_batch
from conftest import DEVICE, DOOR2_BLE, DOOR_BLE, SIM_START, USER, USER_BLE, request, uid
from test_door import b64url_decode, issue
from test_sync import KEY, DirectTransport

OTHER_USER, OTHER_BLE = uid(3), 3


def _flip(cred: bytes, i: int, mask: int = 0x01) -> bytes:
    b = bytearray(cred)
    b[i] ^= mask
    return bytes(b)


# ---- BLE: phone -> door --------------------------------------------------------

def test_changing_any_single_byte_of_a_credential_never_opens_the_door(engine, make_door):
    """All 80 positions, two different bit changes each: 160 altered credentials."""
    door = make_door()
    opened, logged_users = 0, set()
    for i in range(CREDENTIAL_LEN):
        for mask in (0x01, 0x80):
            res = door.present(_flip(issue(engine, door, user=uid(5000 + i), user_ble=5000 + i), i, mask), -50)
            opened += res.ok
            logged_users.add(door.queue.peek(1000)[-1]["userId"])
    assert opened == 0
    assert logged_users == {None}          # nothing the attacker wrote reaches the log as a user id


def test_swapping_in_another_user_id_is_rejected_as_a_bad_signature(engine, make_door):
    door = make_door()
    cred = bytearray(issue(engine, door))
    cred[OFF_USER:OFF_USER + 4] = OTHER_BLE.to_bytes(4, "big")
    res = door.present(bytes(cred), -50)
    assert res.reason == DoorReason.BAD_SIGNATURE and res.user_ble_id is None


def test_combining_the_body_of_one_credential_with_the_tag_of_another_is_rejected(engine, make_door):
    door = make_door()
    a = issue(engine, door, user=USER)
    b = issue(engine, door, user=OTHER_USER, user_ble=OTHER_BLE)
    spliced = a[:OFF_TAG] + b[OFF_TAG:]
    assert door.present(spliced, -50).reason == DoorReason.BAD_SIGNATURE


@pytest.mark.parametrize("cut", [1, 32, 79])
def test_shortened_or_lengthened_credentials_are_rejected(engine, make_door, cut):
    door = make_door()
    cred = issue(engine, door)
    assert door.present(cred[:cut], -50).reason == DoorReason.BAD_FORMAT
    assert door.present(cred + b"\x00" * cut, -50).reason == DoorReason.BAD_FORMAT


def test_holding_a_credential_back_and_sending_it_after_60_s_fails(engine, make_door, sim_clock):
    door = make_door()
    cred = issue(engine, door)
    sim_clock.advance(60_000)
    door.last_sync_uptime = door.uptime_ms()
    assert door.present(cred, -50).reason == DoorReason.STALE_CHALLENGE


def test_redirecting_a_credential_to_another_door_fails(engine, make_door):
    door, other = make_door(), make_door(DOOR2_BLE)
    assert other.present(issue(engine, door), -50).reason == DoorReason.WRONG_DOOR


def test_a_fake_challenge_shown_to_the_phone_only_blocks_that_attempt(engine, make_door):
    """The attacker replaces the door's advertisement with a challenge of its own.
    The phone gets a credential for a challenge the door never issued: a denial
    (the attacker can always jam BLE anyway), never an entry."""
    door = make_door()
    r = engine.check_access(request(challenge="q83vEjRWeJCrze8SNFZ4kA"))      # 16 bytes the door never issued
    assert door.present(b64url_decode(r.credential.blob), -50).reason == DoorReason.STALE_CHALLENGE
    assert door.present(issue(engine, door), -50).ok        # the next honest attempt works


def test_a_captured_credential_opens_the_door_at_most_once(engine, make_door):
    """Attacker copies the credential and races the phone: whoever is first may
    enter, every later copy is refused. One credential = one entry, never two."""
    door = make_door()
    cred = issue(engine, door)
    results = [door.present(cred, -50) for _ in range(5)]
    assert sum(r.ok for r in results) == 1
    assert {r.reason for r in results[1:]} == {DoorReason.REPLAYED}


def test_known_limit_an_unchanged_relay_near_the_door_is_only_bounded_by_rssi_and_60_s(engine, make_door, sim_clock):
    """Documented limit, not a bug in the checks: a relay that passes the bytes on
    unchanged, from a device next to the door, within the 60 s window, looks like
    the phone. Only the RSSI threshold (calibrated on hardware, CE-T12, OQ-9) and
    the 60 s window bound it. See docs/architecture/ce-mitm-tests.md."""
    door = make_door()
    relayed_from_near = door.present(issue(engine, door), -45)
    relayed_from_far = door.present(issue(engine, door, user=OTHER_USER, user_ble=OTHER_BLE), -85)
    assert relayed_from_near.ok
    assert relayed_from_far.reason == DoorReason.TOO_FAR


# ---- Wi-Fi: door <-> backend ---------------------------------------------------

class Attacker(DirectTransport):
    """Sits between the door and the backend's two door endpoints."""

    def __init__(self, **kw):
        super().__init__(**kw)
        self.captured_lists = []
        self.captured_batches = []
        self.captured_acks = []
        self.mode = "pass"

    def fetch_revocations(self, door_ble_id, nonce, request_tag=None):
        body, tag = super().fetch_revocations(door_ble_id, nonce, request_tag)
        self.captured_lists.append((body, tag))
        if self.mode == "empty_list":                    # try to un-revoke everyone
            msg = json.loads(body)
            msg["userIds"] = []
            body = json.dumps(msg, separators=(",", ":"))
        elif self.mode == "replay_old_list" and len(self.captured_lists) > 1:
            body, tag = self.captured_lists[0]
        return body, tag

    def push_logs(self, door_ble_id, body, tag):
        self.captured_batches.append((body, tag))
        if self.mode == "forge_ack":                     # drop the upload, answer "all stored" (no door key: cannot sign)
            return {"ackUpTo": 10 ** 9, "accepted": 0, "duplicates": 0}, "00" * 32
        if self.mode == "replay_ack":                    # drop the upload, replay a real signed ack of an earlier batch
            return self.captured_acks[0]
        ack = super().push_logs(door_ble_id, body, tag)
        self.captured_acks.append(ack)
        return ack


def test_emptying_the_revocation_list_on_the_way_is_detected(make_door):
    door = make_door()
    door.last_sync_uptime = None
    mitm = Attacker(revoked=[USER_BLE], version=3)
    mitm.mode = "empty_list"
    res = door.sync(mitm)
    assert not res["ok"] and res["reason"] == "REVOCATION_BAD_TAG"
    assert door.is_offline()                              # a failed sync never counts as a sync


def test_replaying_an_old_revocation_list_does_not_make_an_offline_door_look_synced(make_door, sim_clock):
    door = make_door()
    mitm = Attacker(revoked=[], version=3)
    assert door.sync(mitm)["ok"]
    sim_clock.advance(11 * 60_000)                        # past max_sync_age: the door is offline now
    mitm.revoked, mitm.version, mitm.mode = [USER_BLE], 4, "replay_old_list"
    res = door.sync(mitm)
    assert not res["ok"] and res["reason"] == "REVOCATION_STALE_RESPONSE"
    assert door.is_offline()


def test_changing_a_log_record_on_the_way_is_rejected_by_the_backend_check(engine, make_door):
    door = make_door()
    door.present(issue(engine, door), -90)               # a denial (TOO_FAR)
    mitm = Attacker()
    mitm.mode = "forge_ack"                               # just capture, do not store
    door.sync(mitm)
    body, tag = mitm.captured_batches[0]
    forged = body.replace('"event":"DENIED"', '"event":"GRANTED"')
    assert forged != body
    assert verify_log_batch(forged, tag, KEY, DOOR_BLE, DEVICE, SIM_START).reason == "BAD_TAG"


def test_re_sending_a_captured_log_batch_only_creates_duplicates(engine, make_door):
    door = make_door()
    for _ in range(3):
        door.present(issue(engine, door), -90)
    backend = DirectTransport()
    mitm = Attacker()
    door.sync(mitm)                                       # Attacker stores in its own copy; we only need the bytes
    body, tag = mitm.captured_batches[0]
    first, _ = backend.push_logs(DOOR_BLE, body, tag)
    again, _ = backend.push_logs(DOOR_BLE, body, tag)
    assert first["accepted"] == 3 and again == {"ackUpTo": first["ackUpTo"], "accepted": 0, "duplicates": 3}


def test_a_forged_ack_does_not_make_the_door_delete_records_nobody_stored(engine, make_door):
    """OQ-13, fixed: the ack is signed by the CE service with the door key and bound to the
    batch, so an attacker who drops the upload cannot answer "stored"."""
    door = make_door()
    for _ in range(5):
        door.present(issue(engine, door), -90)
    mitm = Attacker()
    mitm.mode = "forge_ack"
    res = door.sync(mitm)
    assert not res["ok"] and res["reason"] == "BAD_ACK"
    assert mitm.stored == {}                              # nothing reached the backend
    assert len(door.queue) == 5                           # so nothing was deleted


def test_a_real_ack_replayed_for_a_later_batch_does_not_delete_records(engine, make_door):
    """The ack tag covers the hash of the batch it answers, so a captured genuine ack
    cannot be reused to make the door drop a different, never-stored batch."""
    door = make_door()
    door.present(issue(engine, door), -90)
    mitm = Attacker()
    assert door.sync(mitm)["ok"] and len(door.queue) == 0  # batch 1 stored, its signed ack captured
    for _ in range(3):
        door.present(issue(engine, door), -90)
    mitm.mode = "replay_ack"
    res = door.sync(mitm)
    assert not res["ok"] and res["reason"] == "BAD_ACK"
    assert len(door.queue) == 3
    mitm.mode = "pass"
    assert door.sync(mitm)["ok"] and len(door.queue) == 0  # the next honest sync delivers them
