import json
import random
from datetime import timedelta

from ce_security.config import DEV_MASTER_KEY
from ce_security.protocol import derive_door_key
from ce_security.sim.log_queue import LogQueue
from ce_security.sync import build_revocation_message, event_id_for, verify_log_batch
from conftest import DEVICE, DOOR, SIM_START, USER, uid
from test_door import issue

KEY = derive_door_key(DEV_MASTER_KEY, DOOR)


class DirectTransport:
    """In-process stand-in for the backend's two door endpoints."""

    def __init__(self, revoked=(), version=1):
        self.revoked, self.version = list(revoked), version
        self.stored = {}                  # (device_id, seq) -> event, like UNIQUE(device_id, device_sequence)
        self.drop_next_ack = False

    def fetch_revocations(self, door_id, nonce):
        m = build_revocation_message(door_id, self.version, self.revoked, derive_door_key(DEV_MASTER_KEY, door_id), nonce)
        return m.body, m.tag

    def push_logs(self, door_id, body, tag):
        res = verify_log_batch(body, tag, derive_door_key(DEV_MASTER_KEY, door_id), door_id, DEVICE, SIM_START)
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
        return {"ack_up_to": res.ack_up_to, "accepted": accepted, "duplicates": duplicates}


def test_door_applies_a_signed_revocation_list_and_keeps_it_across_a_power_cut(make_door, tmp_path):
    door = make_door(storage=tmp_path / "d")
    assert door.sync(DirectTransport(revoked=[USER], version=3))["ok"]
    assert door.revoked == {USER} and door.revocation_version == 3
    rebooted = make_door(storage=tmp_path / "d")
    assert rebooted.revoked == {USER} and rebooted.revocation_version == 3


def test_door_rejects_tampered_foreign_rolled_back_and_replayed_lists(make_door, sim_clock):
    door = make_door()
    assert door.apply_revocation_list(*DirectTransport(revoked=[USER], version=5).fetch_revocations(DOOR, door.new_sync_nonce())).ok
    body, tag = DirectTransport(revoked=[], version=6).fetch_revocations(DOOR, door.new_sync_nonce())
    assert door.apply_revocation_list(body.replace('"version":6', '"version":7'), tag).reason == "BAD_TAG"
    foreign = DirectTransport(version=9).fetch_revocations(uid(102), door.new_sync_nonce())
    assert door.apply_revocation_list(*foreign).reason == "BAD_TAG"           # other door's key
    old = DirectTransport(revoked=[], version=4).fetch_revocations(DOOR, door.new_sync_nonce())
    assert door.apply_revocation_list(*old).reason == "ROLLBACK"
    # a captured list answered an earlier request: replaying it must not make the door look synced
    captured = DirectTransport(revoked=[USER], version=5).fetch_revocations(DOOR, door.new_sync_nonce())
    assert door.apply_revocation_list(*captured).ok
    sim_clock.advance(11 * 60 * 1000)
    assert door.is_offline()
    door.new_sync_nonce()
    assert door.apply_revocation_list(*captured).reason == "STALE_RESPONSE"
    assert door.apply_revocation_list(*captured).reason == "STALE_RESPONSE"   # no request pending at all
    assert door.is_offline() and door.revoked == {USER}


def test_a_corrupted_revocation_file_fails_closed_until_the_next_sync(engine, make_door, tmp_path):
    door = make_door(storage=tmp_path / "d")
    door.sync(DirectTransport(revoked=[USER], version=3))
    (tmp_path / "d" / "revocations.json").write_text("{garbage", encoding="utf-8")
    rebooted = make_door(storage=tmp_path / "d", offline_mode="allow")
    rebooted.last_sync_uptime = None
    assert rebooted.revocation_state_lost
    cred = issue(engine, rebooted, user=uid(44))
    assert rebooted.present(cred, -50).reason.name == "OFFLINE_NOT_ALLOWED"
    assert rebooted.sync(DirectTransport(revoked=[USER], version=3))["ok"]
    assert not rebooted.revocation_state_lost and rebooted.revoked == {USER}
    assert rebooted.present(cred, -50).ok


def test_lists_over_the_limit_or_with_bad_ids_are_refused(make_door):
    from ce_security.protocol.keys import MacLabel, mac_hex
    door = make_door()
    nonce = door.new_sync_nonce()
    body = json.dumps({"type": "revocation-list", "door_id": DOOR, "version": 1, "nonce": nonce,
                       "user_ids": [uid(i) for i in range(257)]}, separators=(",", ":"))
    assert door.apply_revocation_list(body, mac_hex(KEY, MacLabel.REVOCATION_LIST, body)).reason == "TOO_MANY"
    nonce = door.new_sync_nonce()
    body = json.dumps({"type": "revocation-list", "door_id": DOOR, "version": 1, "nonce": nonce, "user_ids": [5]})
    assert door.apply_revocation_list(body, mac_hex(KEY, MacLabel.REVOCATION_LIST, body)).reason == "BAD_BODY"


def test_bounded_staleness_a_revoked_user_works_only_until_the_next_sync(engine, make_door):
    door = make_door()
    cred_before = issue(engine, door)
    t = DirectTransport(revoked=[], version=1)
    door.sync(t)
    t.revoked, t.version = [USER], 2               # admin revokes; backend bumps policy_version
    assert door.present(cred_before, -50).ok        # door has not synced yet: the documented window
    cred2 = issue(engine, door, user=USER)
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


def test_wall_time_is_reconstructed_for_the_current_boot_only(make_door, sim_clock, engine, tmp_path):
    door = make_door(storage=tmp_path / "d")
    door.present(issue(engine, door), -50)
    sim_clock.advance(5_000)
    rebooted = make_door(storage=tmp_path / "d")      # power cut: record now belongs to an old boot
    rebooted.present(b"junk", -50)
    sim_clock.advance(7_000)
    body = json.dumps({"type": "log-batch", "door_id": DOOR, "boot_id": rebooted.boot_id,
                       "uptime_ms": rebooted.uptime_ms(), "records": rebooted.queue.peek()})
    from ce_security.sync import sign_log_batch
    res = verify_log_batch(body, sign_log_batch(body, KEY), KEY, DOOR, DEVICE, SIM_START)
    old, new = res.events
    assert old["time_source"] == "server_receipt"
    assert new["time_source"] == "device_uptime"
    assert new["occurred_at_device"] == (SIM_START - timedelta(milliseconds=7_000)).isoformat()
    assert old["decision"] == "granted" and new["decision"] == "denied" and new["user_id"] is None
    assert old["event_id"] == event_id_for(DEVICE, old["device_sequence"])


def test_forged_or_malformed_batches_are_rejected():
    body = json.dumps({"type": "log-batch", "door_id": DOOR, "boot_id": 1, "uptime_ms": 5, "records": []})
    from ce_security.sync import sign_log_batch
    tag = sign_log_batch(body, KEY)
    assert verify_log_batch(body + " ", tag, KEY, DOOR, DEVICE, SIM_START).reason == "BAD_TAG"
    other = derive_door_key(DEV_MASTER_KEY, uid(102))
    assert verify_log_batch(body, tag, other, uid(102), DEVICE, SIM_START).reason == "BAD_TAG"
    bad = json.dumps({"type": "log-batch", "door_id": DOOR, "boot_id": 1, "uptime_ms": 5, "records": [{"seq": 0}]})
    assert verify_log_batch(bad, sign_log_batch(bad, KEY), KEY, DOOR, DEVICE, SIM_START).reason == "BAD_RECORD"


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
            door.present(issue(engine, door, user=uid(3000 + generated)), -50)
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
