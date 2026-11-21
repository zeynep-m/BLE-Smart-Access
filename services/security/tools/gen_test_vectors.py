"""Generate firmware/esp32-c3/host_test/test_vectors.h from the Python reference.

    python services/security/tools/gen_test_vectors.py

The expected result of every step is not written by hand: it is whatever the
Python DoorSimulator returns for the same sequence. The C core then has to
agree with Python step by step (make -C firmware/esp32-c3/host_test).
"""

from __future__ import annotations

import sys
import tempfile
import uuid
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

SYNC_NEVER = 0xFFFFFFFF
MAX_SYNC_AGE_MS = 600_000
THRESHOLD = -70


def uid(n: int) -> str:
    return f"00000000-0000-4000-8000-{n:012d}"


DOOR = uid(101)
# several ids, deliberately unsorted, so the C side's sort + binary search is exercised
REVOKED = [uid(n) for n in (900, 5, 77, 31, 600, 2, 450)]
OTHER_DOOR = uid(102)
KEY = derive_door_key(DEV_MASTER_KEY, DOOR)
CHALLENGES = [bytes((k * 16 + i) & 0xFF for i in range(16)) for k in range(4)]
_nonce = 0


def next_nonce() -> bytes:
    global _nonce
    _nonce += 1
    return _nonce.to_bytes(16, "big")


def mint(challenge: bytes, user: int = 1, door: str = DOOR, key: bytes = KEY) -> bytes:
    return encode_credential(CredentialFields(uuid.UUID(uid(user)), uuid.UUID(door), challenge,
                                              next_nonce(), 1_791_000_000, 60), key)


def main() -> None:
    queue = list(CHALLENGES)
    clock = SimClock(datetime(2026, 10, 7, 7, 0, tzinfo=timezone.utc))
    with tempfile.TemporaryDirectory() as tmp:
        door = DoorSimulator(DOOR, KEY, tmp, clock, rssi_threshold_dbm=THRESHOLD, offline_mode="deny",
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
        tampered[55] ^= 0x01
        verify("one bit flipped in the nonce", bytes(tampered))
        verify("103 bytes", mint(CHALLENGES[0])[:103])
        v1 = bytearray(mint(CHALLENGES[0]))
        v1[0] = 0x01
        verify("version byte 1 (old format)", bytes(v1))
        verify("challenge the door never issued", mint(CHALLENGES[3]))
        verify("revoked user 5", mint(CHALLENGES[0], user=5))
        verify("revoked user 2 (smallest id)", mint(CHALLENGES[0], user=2))
        verify("revoked user 900 (largest id)", mint(CHALLENGES[0], user=900))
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
           f"static const uint8_t VEC_DOOR_ID[16] = {{ {hx(uuid.UUID(DOOR).bytes)} }};  /* {DOOR} */",
           f"static const uint8_t VEC_KEY[32] = {{ {hx(KEY)} }};", "",
           f"#define VEC_REVOKED_COUNT {len(REVOKED)}",
           f"static const uint8_t VEC_REVOKED[{len(REVOKED)} * 16] = {{ {hx(b''.join(uuid.UUID(u).bytes for u in REVOKED))} }};", ""]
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
