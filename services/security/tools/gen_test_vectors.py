"""Generate firmware/esp32-c3/host_test/test_vectors.h from the Python reference.

    python services/security/tools/gen_test_vectors.py

The expected result of every step is not written by hand: it is whatever the
Python DoorSimulator returns for the same sequence. The C core then has to
agree with Python step by step (make -C firmware/esp32-c3/host_test).
"""

from __future__ import annotations

import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from ce_security.config import DEV_MASTER_KEY  # noqa: E402
from ce_security.protocol.constants import CHALLENGE_PERIOD_MS  # noqa: E402
from ce_security.protocol.credential import CredentialFields, encode_credential  # noqa: E402
from ce_security.protocol.keys import derive_door_key  # noqa: E402
from ce_security.sim.clock import SimClock  # noqa: E402
from ce_security.sim.door import DoorSimulator  # noqa: E402
from ce_security.protocol.keys import MacLabel, mac_hex  # noqa: E402
from ce_security.sync.log_batch import sign_log_ack, sign_log_batch  # noqa: E402
from ce_security.sync.revocation import (build_revocation_message, parse_revocation_message,  # noqa: E402
                                         sign_revocation_request)

SYNC_NEVER = 0xFFFFFFFF
MAX_SYNC_AGE_MS = 600_000
THRESHOLD = -70


DOOR = 101                          # doors.ble_id
# several ids, deliberately unsorted, so the C side's sort + binary search is exercised
REVOKED = [900, 5, 77, 31, 600, 2, 450, 4_000_000_000]      # users.ble_id, one above 2^31
OTHER_DOOR = 102
KEY = derive_door_key(DEV_MASTER_KEY, DOOR)
REVREQ_NONCE = "0123456789abcdef0123456789abcdef"
ACK_BODY = '{"type":"log-batch","doorId":101,"bootId":1,"uptimeMs":5000,"records":[]}'
ACK_UP_TO = 42
CHALLENGES = [bytes((k * 16 + i) & 0xFF for i in range(16)) for k in range(4)]
_nonce = 0


def next_nonce() -> bytes:
    global _nonce
    _nonce += 1
    return _nonce.to_bytes(16, "big")


def mint(challenge: bytes, user: int = 1, door: int = DOOR, key: bytes = KEY) -> bytes:
    return encode_credential(CredentialFields(user, door, challenge, next_nonce(), 1_791_000_000, 60), key)


REVLIST_NAMES = ["OK", "BAD_TAG", "BAD_BODY", "WRONG_DOOR", "STALE_RESPONSE", "ROLLBACK", "TOO_MANY"]
N1, N2 = "11" * 16, "22" * 16


def revlist_cases() -> list[dict]:
    """Signed revocation lists, each judged by the Python parser with the state it leaves behind."""
    def signed(body: str) -> str:
        return mac_hex(KEY, MacLabel.REVOCATION_LIST, body)

    good = build_revocation_message(DOOR, 3, [17, 5, 4_000_000_000], KEY, N1,
                                    {"offlineMode": "enabled", "rssiThreshold": -80})
    cases = [
        ("valid list v3, config enabled / -80 dBm", good.body, good.tag, N1),
        ("same list, tag with one character changed", good.body, ("1" if good.tag[0] == "0" else "0") + good.tag[1:], N1),
        ("list signed for door 102", build_revocation_message(OTHER_DOOR, 9, [], KEY, N1).body, None, N1),
        ("answer to another fetch (nonce)", build_revocation_message(DOOR, 9, [], KEY, N2).body, None, N1),
        ("no fetch pending", good.body, good.tag, None),
        ("older version 2 (rollback)", build_revocation_message(DOOR, 2, [], KEY, N1).body, None, N1),
        ("257 users", '{"type":"revocation-list","doorId":101,"version":9,"userIds":['
                      + ",".join(str(i) for i in range(1, 258)) + '],"nonce":"' + N1 + '"}', None, N1),
        ("not JSON", "revocation-list 101", None, N1),
        ("wrong type", '{"type":"log-batch","doorId":101,"version":9,"userIds":[],"nonce":"' + N1 + '"}', None, N1),
        ("user id 0", '{"type":"revocation-list","doorId":101,"version":9,"userIds":[0],"nonce":"' + N1 + '"}', None, N1),
        ("user id as string", '{"type":"revocation-list","doorId":101,"version":9,"userIds":["5"],"nonce":"' + N1 + '"}', None, N1),
        ("version as string", '{"type":"revocation-list","doorId":101,"version":"9","userIds":[],"nonce":"' + N1 + '"}', None, N1),
        ("unknown config key", '{"type":"revocation-list","doorId":101,"version":9,"userIds":[],"nonce":"' + N1
                               + '","config":{"unlockMs":5000}}', None, N1),
        ("rssiThreshold -101", '{"type":"revocation-list","doorId":101,"version":9,"userIds":[],"nonce":"' + N1
                               + '","config":{"rssiThreshold":-101}}', None, N1),
        ("trailing garbage after the object", good.body + "x", None, N1),
        ("pretty-printed, other key order, unknown key, v4, offline disabled",
         '{\n  "nonce": "' + N1 + '",\n  "userIds": [ 900, 2 ],\n  "note": {"a": [1, {"b": null}], "c": "x\\"y"},\n'
         '  "config": { "rssiThreshold": -100, "offlineMode": "disabled" },\n  "version": 4,\n  "doorId": 101,\n'
         '  "type": "revocation-list"\n}', None, N1),
        ("same version 4 again is accepted", build_revocation_message(DOOR, 4, [7], KEY, N1).body, None, N1),
        ("empty list v5, no config keeps the settings", build_revocation_message(DOOR, 5, [], KEY, N1).body, None, N1),
    ]
    out, version, ids, offline_deny, rssi = [], 1, [], 1, THRESHOLD
    for name, body, tag, nonce in cases:
        tag = signed(body) if tag is None else tag
        r = parse_revocation_message(body, tag, KEY, DOOR, version, nonce)
        code = REVLIST_NAMES.index("OK" if r.ok else r.reason)
        if r.ok:
            version, ids = r.version, list(r.user_ids)
            offline_deny = {"enabled": 0, "disabled": 1}.get(r.config.get("offlineMode"), offline_deny)
            rssi = r.config.get("rssiThreshold", rssi)
        out.append({"name": f"{name} -> {REVLIST_NAMES[code]}", "body": body, "tag": tag, "nonce": nonce,
                    "expected": code, "version": version, "count": len(ids), "offline_deny": offline_deny,
                    "rssi": rssi, "first_id": min(ids) if ids else 0})
    return out


def c_str(text: str) -> str:
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n") + '"'


def main() -> None:
    queue = list(CHALLENGES)
    clock = SimClock(datetime(2026, 10, 7, 7, 0, tzinfo=timezone.utc))
    with tempfile.TemporaryDirectory() as tmp:
        door = DoorSimulator(DOOR, KEY, tmp, clock, rssi_threshold_dbm=THRESHOLD, offline_mode="disabled",
                             max_sync_age_ms=MAX_SYNC_AGE_MS, random_bytes=lambda n: queue.pop(0))
        door.revoked = set(REVOKED)
        door.last_sync_uptime = door.uptime_ms()
        steps = [{"kind": "ROTATE", "data": CHALLENGES[0], "name": "boot: first challenge"}]

        def rotate(i: int) -> None:
            clock.advance(CHALLENGE_PERIOD_MS)
            door.last_sync_uptime = door.uptime_ms()        # keep the door freshly synced
            door.advertisement()
            steps.append({"kind": "ROTATE", "data": CHALLENGES[i], "name": f"rotate to C{i}"})

        def verify(name: str, data: bytes, rssi: int = -50, sync_age: int | None = 0) -> bytes:
            door.last_sync_uptime = None if sync_age is None else door.uptime_ms() - sync_age
            r = door.present(data, rssi)
            steps.append({"kind": "VERIFY", "data": data, "rssi": rssi,
                          "sync_age": SYNC_NEVER if sync_age is None else sync_age,
                          "expected": r.code, "expected_name": r.reason.name, "name": name})
            return data

        first = verify("valid credential on C0", mint(CHALLENGES[0]))
        verify("same bytes again", first)
        verify("valid but measured at -85 dBm", mint(CHALLENGES[0], user=7), rssi=-85)
        verify("credential for another door", mint(CHALLENGES[0], door=OTHER_DOOR,
                                                    key=derive_door_key(DEV_MASTER_KEY, OTHER_DOOR)))
        tampered = bytearray(mint(CHALLENGES[0]))
        tampered[30] ^= 0x01
        verify("one bit flipped in the nonce", bytes(tampered))
        verify("79 bytes", mint(CHALLENGES[0])[:79])
        v2 = bytearray(mint(CHALLENGES[0]))
        v2[0] = 0x02
        verify("version byte 2 (unknown format)", bytes(v2))
        long = mint(CHALLENGES[0]) + b"\x00"
        verify("81 bytes", long)
        verify("challenge the door never issued", mint(CHALLENGES[3]))
        verify("revoked user 5", mint(CHALLENGES[0], user=5))
        verify("revoked user 2 (smallest id)", mint(CHALLENGES[0], user=2))
        verify("revoked user 900", mint(CHALLENGES[0], user=900))
        verify("revoked user 4000000000 (largest id, above 2^31)", mint(CHALLENGES[0], user=4_000_000_000))
        verify("not revoked user 3999999999", mint(CHALLENGES[0], user=3_999_999_999))
        verify("not revoked user 6 (between revoked ids)", mint(CHALLENGES[0], user=6))
        verify("synced exactly 10 min ago is still online", mint(CHALLENGES[0], user=13), sync_age=600_000)
        verify("synced 10 min + 1 ms ago is offline", mint(CHALLENGES[0], user=14), sync_age=600_001)
        verify("offline door in deny mode, never synced", mint(CHALLENGES[0], user=12), sync_age=None)
        verify("offline door in deny mode, synced 11 min ago", mint(CHALLENGES[0], user=12), sync_age=660_000)
        verify("synced 9 min ago is still online", mint(CHALLENGES[0], user=12), sync_age=540_000)
        verify("revoked user while offline -> REVOKED first", mint(CHALLENGES[0], user=5), sync_age=None)
        rotate(1)
        verify("C0 still inside the window", mint(CHALLENGES[0], user=9))
        verify("first credential replayed after rotation", first)
        rotate(2)
        rotate(3)
        verify("C0 after it left the ring", mint(CHALLENGES[0], user=9))
        verify("valid credential on C3", mint(CHALLENGES[3], user=11))
        for i in range(31):                       # fill the C3 replay slots (one used above)
            verify(f"fill C3 slot {i + 2}", mint(CHALLENGES[3], user=1000 + i))
        verify("33rd credential on one challenge", mint(CHALLENGES[3], user=2000))

    def hx(b: bytes) -> str:
        return ", ".join(f"0x{x:02x}" for x in b)

    out = ["/* GENERATED by services/security/tools/gen_test_vectors.py from the Python reference. Do not edit. */",
           "#ifndef CE_TEST_VECTORS_H", "#define CE_TEST_VECTORS_H", "", "#include <stddef.h>", "#include <stdint.h>", "",
           f"#define VEC_RSSI_THRESHOLD ({THRESHOLD})", "#define VEC_OFFLINE_DENY 1",
           f"#define VEC_MAX_SYNC_AGE_MS {MAX_SYNC_AGE_MS}u", "",
           f"#define VEC_DOOR_BLE_ID {DOOR}u",
           f"static const uint8_t VEC_KEY[32] = {{ {hx(KEY)} }};", "",
           f"#define VEC_REVOKED_COUNT {len(REVOKED)}",
           f"static const uint32_t VEC_REVOKED[{len(REVOKED)}] = {{ {', '.join(f'{u}u' for u in REVOKED)} }};", "",
           "/* Revocation-list fetch tag (OQ-8) for a fixed nonce. */",
           f"#define VEC_REVREQ_NONCE \"{REVREQ_NONCE}\"",
           f"#define VEC_REVREQ_TAG \"{sign_revocation_request(DOOR, REVREQ_NONCE, KEY)}\"", "",
           "/* Signed log-upload ack (OQ-13) for a fixed batch body. */",
           f"#define VEC_LOGACK_BODY \"{ACK_BODY.replace(chr(34), chr(92) + chr(34))}\"",
           f"#define VEC_LOGACK_UP_TO {ACK_UP_TO}u",
           f"#define VEC_LOGACK_TAG \"{sign_log_ack(DOOR, ACK_BODY, ACK_UP_TO, KEY)}\"", "",
           "/* Log-upload tag (ce-logbatch/v1) for the same batch body. */",
           f"#define VEC_LOGBATCH_TAG \"{sign_log_batch(ACK_BODY, KEY)}\"", "",
           "/* Signed revocation lists, applied in order; expected result and door state afterwards. */",
           "typedef struct { const char *name; const char *body; const char *tag; const char *nonce; int expected;",
           "                 uint32_t version; size_t count; int offline_deny; int rssi; uint32_t first_id; } vec_revlist_t;",
           "static const vec_revlist_t VEC_REVLISTS[] = {"]
    for c in revlist_cases():
        out.append(f"    {{ {c_str(c['name'])}, {c_str(c['body'])}, \"{c['tag']}\", "
                   f"{'NULL' if c['nonce'] is None else chr(34) + c['nonce'] + chr(34)}, {c['expected']}, "
                   f"{c['version']}u, {c['count']}, {c['offline_deny']}, {c['rssi']}, {c['first_id']}u }},")
    out += ["};", "#define VEC_REVLIST_COUNT (sizeof(VEC_REVLISTS) / sizeof(VEC_REVLISTS[0]))", ""]
    for i, s in enumerate(steps):
        out.append(f"static const uint8_t vec_data_{i}[] = {{ {hx(s['data'])} }};")
    out += ["", "enum { VEC_ROTATE = 0, VEC_VERIFY = 1 };", "",
            "typedef struct { int kind; const uint8_t *data; size_t len; int rssi; uint32_t sync_age; int expected; const char *name; } vec_step_t;",
            "", "static const vec_step_t VEC_STEPS[] = {"]
    for i, s in enumerate(steps):
        label = s["name"] + (f" -> {s['expected_name']}" if "expected_name" in s else "")
        out.append(f"    {{ VEC_{s['kind']}, vec_data_{i}, {len(s['data'])}, {s.get('rssi', 0)}, "
                   f"{s.get('sync_age', 0)}u, {s.get('expected', 0)}, \"{label}\" }},")
    out += ["};", "", "#define VEC_STEP_COUNT (sizeof(VEC_STEPS) / sizeof(VEC_STEPS[0]))", "", "#endif", ""]

    target = ROOT.parents[1] / "firmware" / "esp32-c3" / "host_test" / "test_vectors.h"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("\n".join(out), encoding="utf-8", newline="\n")
    print(f"wrote {len(steps)} steps to {target}")
    for s in steps:
        if s["kind"] == "VERIFY":
            print(f"  {s['expected_name']:<20} {s['name']}")


if __name__ == "__main__":
    main()
