import json
import random
from datetime import timedelta

import pytest

from ce_security.config import DEV_MASTER_KEY
from ce_security.protocol import derive_door_key
from ce_security.sim.log_queue import LogQueue
from ce_security.sync import (build_revocation_message, event_id_for, sign_log_ack, sign_log_batch,
                              sign_revocation_request, verify_log_ack, verify_log_batch,
                              verify_revocation_request)
from conftest import DEVICE, DOOR2_BLE, DOOR_BLE, SIM_START, USER_BLE
from test_door import issue

KEY = derive_door_key(DEV_MASTER_KEY, DOOR_BLE)


class DirectTransport:
    """In-process stand-in for the backend's two door endpoints."""

    def __init__(self, revoked=(), version=1, config=None):
        self.revoked, self.version, self.config = list(revoked), version, config
        self.stored = {}                  # (device_id, seq) -> event, like UNIQUE(device_id, device_sequence)
        self.drop_next_ack = False

    def fetch_revocations(self, door_ble_id, nonce, request_tag=None):
        if request_tag is not None:
            assert verify_revocation_request(door_ble_id, nonce, request_tag, derive_door_key(DEV_MASTER_KEY, door_ble_id))
        m = build_revocation_message(door_ble_id, self.version, self.revoked,
                                     derive_door_key(DEV_MASTER_KEY, door_ble_id), nonce, self.config)
        return m.body, m.tag

    def push_logs(self, door_ble_id, body, tag):
        res = verify_log_batch(body, tag, derive_door_key(DEV_MASTER_KEY, door_ble_id), door_ble_id, DEVICE, SIM_START)
        assert res.ok, res.reason
        accepted = duplicates = 0
        for e in res.events:
            k = (e["device_id"], e["device_sequence"])
            if k in self.stored:
                duplicates += 1
            else:
                self.stored[k] = e
                accepted += 1
        if self.drop_next_ack:
            self.drop_next_ack = False
            raise ConnectionError("ack lost")
        return {"ackUpTo": res.ack_up_to, "accepted": accepted, "duplicates": duplicates}, res.ack_tag   # LogBatchAck + X-CE-Tag


def test_door_applies_a_signed_revocation_list_and_keeps_it_across_a_power_cut(make_door, tmp_path):
    door = make_door(storage=tmp_path / "d")
    assert door.sync(DirectTransport(revoked=[USER_BLE], version=3))["ok"]
    assert door.revoked == {USER_BLE} and door.revocation_version == 3
    rebooted = make_door(storage=tmp_path / "d")
    assert rebooted.revoked == {USER_BLE} and rebooted.revocation_version == 3


def test_list_wire_format_is_the_contract_message_plus_nonce_and_config():
    m = build_revocation_message(101, 3, [17, 5], derive_door_key(DEV_MASTER_KEY, 101), "ab" * 16)
    assert json.loads(m.body) == {"type": "revocation-list", "doorId": 101, "version": 3, "userIds": [5, 17],
                                  "nonce": "ab" * 16}
    m = build_revocation_message(101, 3, [], derive_door_key(DEV_MASTER_KEY, 101), "ab" * 16,
                                 {"offlineMode": "disabled", "rssiThreshold": -65})
    assert json.loads(m.body)["config"] == {"offlineMode": "disabled", "rssiThreshold": -65}


def test_door_settings_arrive_with_the_signed_list_and_survive_a_power_cut(engine, make_door, tmp_path):
    door = make_door(storage=tmp_path / "d")
    assert (door.offline_mode, door.rssi_threshold_dbm) == ("enabled", -70)
    assert door.sync(DirectTransport(version=2, config={"offlineMode": "disabled", "rssiThreshold": -60}))["ok"]
    assert (door.offline_mode, door.rssi_threshold_dbm) == ("disabled", -60)
    rebooted = make_door(storage=tmp_path / "d")
    assert (rebooted.offline_mode, rebooted.rssi_threshold_dbm) == ("disabled", -60)
    cred = issue(engine, rebooted)
    assert rebooted.present(cred, -61).reason.name == "TOO_FAR"            # new threshold in force
    for bad in ({"offlineMode": "maybe"}, {"rssiThreshold": 5}, {"rssiThreshold": True}, {"other": 1}):
        with pytest.raises(ValueError):
            build_revocation_message(1, 1, [], KEY, "ab" * 16, bad)


def test_door_rejects_tampered_foreign_rolled_back_and_replayed_lists(make_door, sim_clock):
    door = make_door()
    assert door.apply_revocation_list(*DirectTransport(revoked=[USER_BLE], version=5).fetch_revocations(DOOR_BLE, door.new_sync_nonce())).ok
    body, tag = DirectTransport(revoked=[], version=6).fetch_revocations(DOOR_BLE, door.new_sync_nonce())
    assert door.apply_revocation_list(body.replace('"version":6', '"version":7'), tag).reason == "BAD_TAG"
    foreign = DirectTransport(version=9).fetch_revocations(DOOR2_BLE, door.new_sync_nonce())
    assert door.apply_revocation_list(*foreign).reason == "BAD_TAG"           # other door's key
    old = DirectTransport(revoked=[], version=4).fetch_revocations(DOOR_BLE, door.new_sync_nonce())
    assert door.apply_revocation_list(*old).reason == "ROLLBACK"
    # a captured list answered an earlier request: replaying it must not make the door look synced
    captured = DirectTransport(revoked=[USER_BLE], version=5).fetch_revocations(DOOR_BLE, door.new_sync_nonce())
    assert door.apply_revocation_list(*captured).ok
    sim_clock.advance(11 * 60 * 1000)
    assert door.is_offline()
    door.new_sync_nonce()
    assert door.apply_revocation_list(*captured).reason == "STALE_RESPONSE"
    assert door.apply_revocation_list(*captured).reason == "STALE_RESPONSE"   # no request pending at all
    assert door.is_offline() and door.revoked == {USER_BLE}


def test_a_corrupted_revocation_file_fails_closed_until_the_next_sync(engine, make_door, tmp_path):
    door = make_door(storage=tmp_path / "d")
    door.sync(DirectTransport(revoked=[USER_BLE], version=3))
    (tmp_path / "d" / "revocations.json").write_text("{garbage", encoding="utf-8")
    rebooted = make_door(storage=tmp_path / "d", offline_mode="enabled")
    rebooted.last_sync_uptime = None
    assert rebooted.revocation_state_lost
    cred = issue(engine, rebooted, user_ble=44)
    assert rebooted.present(cred, -50).reason.name == "OFFLINE_NOT_ALLOWED"
    assert rebooted.sync(DirectTransport(revoked=[USER_BLE], version=3))["ok"]
    assert not rebooted.revocation_state_lost and rebooted.revoked == {USER_BLE}
    assert rebooted.present(cred, -50).ok


def test_lists_over_the_limit_or_with_bad_ids_are_refused(make_door):
    from ce_security.protocol.keys import MacLabel, mac_hex
    door = make_door()

    def signed(**over):
        msg = {"type": "revocation-list", "doorId": DOOR_BLE, "version": 1, "nonce": door.new_sync_nonce(),
               "userIds": [5], **over}
        body = json.dumps(msg, separators=(",", ":"))
        return door.apply_revocation_list(body, mac_hex(KEY, MacLabel.REVOCATION_LIST, body)).reason

    assert signed(userIds=list(range(1, 258))) == "TOO_MANY"
    assert signed(userIds=["5"]) == "BAD_BODY"
    assert signed(userIds=[0]) == "BAD_BODY"
    assert signed(config={"offlineMode": "maybe"}) == "BAD_BODY"
    assert signed(version=True) == "BAD_BODY"
    assert signed(doorId=DOOR2_BLE) == "WRONG_DOOR"


def test_bounded_staleness_a_revoked_user_works_only_until_the_next_sync(engine, make_door):
    door = make_door()
    cred_before = issue(engine, door)
    t = DirectTransport(revoked=[], version=1)
    door.sync(t)
    t.revoked, t.version = [USER_BLE], 2           # admin revokes; backend bumps policy_version
    assert door.present(cred_before, -50).ok        # door has not synced yet: the documented window
    cred2 = issue(engine, door)
    door.sync(t)
    assert door.present(cred2, -50).reason.name == "REVOKED"


def test_log_queue_survives_restarts_and_never_reuses_a_sequence_number(tmp_path):
    q = LogQueue(tmp_path)
    assert [q.append({"n": i}) for i in range(3)] == [1, 2, 3]
    q.ack(2)
    q2 = LogQueue(tmp_path)
    assert [r["seq"] for r in q2.peek()] == [3]
    assert q2.append({"n": 9}) == 4
    q2.ack(4)
    assert LogQueue(tmp_path).append({}) == 5


def test_a_torn_last_line_is_dropped_not_glued_to_the_next_record(tmp_path):
    q = LogQueue(tmp_path)
    q.append({"n": 1})
    # append() persists next_seq first, then the record; the power cut hits mid-record
    q.meta_path.write_text(json.dumps({"next_seq": 3}), encoding="utf-8")
    with open(q.queue_path, "a", encoding="utf-8") as f:
        f.write('{"seq": 2, "n"')
    q2 = LogQueue(tmp_path)
    assert q2.append({"n": 3}) == 3
    lines = q2.queue_path.read_text(encoding="utf-8").splitlines()
    assert [json.loads(x)["seq"] for x in lines] == [1, 3]


def batch_body(door, records=None):
    return json.dumps({"type": "log-batch", "doorId": DOOR_BLE, "bootId": door.boot_id,
                       "uptimeMs": door.uptime_ms(), "records": door.queue.peek() if records is None else records})


def test_wall_time_is_reconstructed_for_the_current_boot_only(make_door, sim_clock, engine, tmp_path):
    door = make_door(storage=tmp_path / "d")
    door.present(issue(engine, door), -50)
    sim_clock.advance(5_000)
    rebooted = make_door(storage=tmp_path / "d")      # power cut: record now belongs to an old boot
    rebooted.present(b"junk", -50)
    sim_clock.advance(7_000)
    body = batch_body(rebooted)
    res = verify_log_batch(body, sign_log_batch(body, KEY), KEY, DOOR_BLE, DEVICE, SIM_START)
    old, new = res.events
    assert old["time_source"] == "server_receipt"
    assert new["time_source"] == "device_uptime"
    assert new["occurred_at_device"] == (SIM_START - timedelta(milliseconds=7_000)).isoformat()
    assert old["decision"] == "granted" and new["decision"] == "denied" and new["user_ble_id"] is None
    assert old["user_ble_id"] == USER_BLE and len(old["credential_ref"]) == 36        # UUID column
    assert old["event_id"] == event_id_for(DEVICE, old["device_sequence"])


def test_only_offline_approvals_need_review(make_door, engine):
    door = make_door()
    door.last_sync_uptime = None                                    # offline
    door.present(issue(engine, door), -50)                          # approved offline
    door.present(b"junk", -50)                                      # denied offline
    door.last_sync_uptime = door.uptime_ms()
    door.present(issue(engine, door, user_ble=9), -50)              # approved online
    body = batch_body(door)
    res = verify_log_batch(body, sign_log_batch(body, KEY), KEY, DOOR_BLE, DEVICE, SIM_START)
    assert [e["offline_review_required"] for e in res.events] == [True, False, False]


def test_forged_or_malformed_batches_are_rejected():
    body = json.dumps({"type": "log-batch", "doorId": DOOR_BLE, "bootId": 1, "uptimeMs": 5, "records": []})
    tag = sign_log_batch(body, KEY)
    assert verify_log_batch(body + " ", tag, KEY, DOOR_BLE, DEVICE, SIM_START).reason == "BAD_TAG"
    other = derive_door_key(DEV_MASTER_KEY, DOOR2_BLE)
    assert verify_log_batch(body, tag, other, DOOR2_BLE, DEVICE, SIM_START).reason == "BAD_TAG"
    base = {"seq": 1, "bootId": 1, "event": "GRANTED", "reason": "OK"}
    for rec in ({"seq": 0}, {**base, "event": "granted"}, {**base, "userId": 0}, {**base, "credentialId": "xyz"},
                {**base, "rssi": "loud"}, {**base, "bootId": True}):
        bad = json.dumps({"type": "log-batch", "doorId": DOOR_BLE, "bootId": 1, "uptimeMs": 5, "records": [rec]})
        assert verify_log_batch(bad, sign_log_batch(bad, KEY), KEY, DOOR_BLE, DEVICE, SIM_START).reason == "BAD_RECORD", rec
    wrong_door = json.dumps({"type": "log-batch", "doorId": DOOR2_BLE, "bootId": 1, "uptimeMs": 5, "records": []})
    assert verify_log_batch(wrong_door, sign_log_batch(wrong_door, KEY), KEY, DOOR_BLE, DEVICE, SIM_START).reason == "BAD_BODY"


def test_reconciliation_20_cycles_power_cuts_and_lost_acks_lose_and_duplicate_nothing(engine, make_door, sim_clock, tmp_path):
    """Section 7.2 offline record preservation: 20 disconnect/reconnect cycles, at
    least 10 events each, power cut in at least 5 cycles, then reconcile."""
    rng = random.Random(7)
    storage = tmp_path / "d"
    door = make_door(storage=storage)
    t = DirectTransport()
    generated = 0
    for cycle in range(20):
        door.online = False
        for _ in range(10 + rng.randint(0, 3)):
            sim_clock.advance(61_000)
            door.present(issue(engine, door, user_ble=3000 + generated), -50)
            generated += 1
        if cycle % 4 == 0:                              # 5 power cuts
            door = make_door(storage=storage)
        door.online = True
        t.drop_next_ack = cycle % 3 == 0               # server stored the batch but the ack was lost
        door.sync(t)
        door.sync(t)
    assert len(door.queue) == 0
    assert len(t.stored) == generated
    seqs = sorted(k[1] for k in t.stored)
    assert seqs == list(range(1, generated + 1))


def test_revocation_request_tag_proves_the_fetch_comes_from_the_door():
    """OQ-8: only the door's key can produce the X-CE-Tag of its revocation-list GET."""
    key = derive_door_key(DEV_MASTER_KEY, DOOR_BLE)
    nonce = "ab" * 16
    tag = sign_revocation_request(DOOR_BLE, nonce, key)
    assert verify_revocation_request(DOOR_BLE, nonce, tag, key)
    assert not verify_revocation_request(DOOR_BLE, "cd" * 16, tag, key)                 # other nonce
    assert not verify_revocation_request(DOOR2_BLE, nonce, tag, derive_door_key(DEV_MASTER_KEY, DOOR2_BLE))
    assert not verify_revocation_request(DOOR_BLE, nonce, sign_log_batch(f"{DOOR_BLE}\n{nonce}", key), key)  # other label
    assert not verify_revocation_request(DOOR_BLE, nonce, None, key)
    assert not verify_revocation_request(DOOR_BLE, "short", tag, key)


def test_log_ack_tag_is_bound_to_door_batch_and_ack_value():
    """OQ-13: only the CE service (door key) can say "stored up to n" for this exact batch."""
    body = '{"type":"log-batch","doorId":1,"bootId":1,"uptimeMs":5,"records":[]}'
    tag = sign_log_ack(DOOR_BLE, body, 7, KEY)
    assert verify_log_ack(DOOR_BLE, body, 7, tag, KEY)
    assert not verify_log_ack(DOOR_BLE, body, 8, tag, KEY)                       # other ack value
    assert not verify_log_ack(DOOR_BLE, body + " ", 7, tag, KEY)                 # other batch
    assert not verify_log_ack(DOOR2_BLE, body, 7, tag, derive_door_key(DEV_MASTER_KEY, DOOR2_BLE))
    assert not verify_log_ack(DOOR_BLE, body, 7, sign_log_batch(body, KEY), KEY)  # other label
    assert not verify_log_ack(DOOR_BLE, body, "7", tag, KEY)
    assert not verify_log_ack(DOOR_BLE, body, 7, None, KEY)
