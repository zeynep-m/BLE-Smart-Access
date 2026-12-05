"""End-to-end walkthrough of the CE layer, everything else simulated.

    python tests/integration/ce_access_flow/demo.py

Real: CE security service (FastAPI, over HTTP), policy engine, credential
signing, door verification logic, revocation lists, log batches.
Simulated: the Software backend and database (fake_backend.py, same tables as
the shared migration), the iOS app, the ESP32-C3 (BLE, RSSI, flash, relay) and
the clock (Wednesday 10:00 Istanbul, so schedules behave the same every run).
"""

from __future__ import annotations

import sys
import tempfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")   # Windows consoles default to cp1252

from world import build_world, uid  # noqa: E402


def main() -> None:
    w = build_world(Path(tempfile.mkdtemp(prefix="ce-demo-")))
    lab = w.door(101)
    lab.sync(w.transport)
    show = lambda who, what: print(f"   {who:<9} {what}")  # noqa: E731
    says = lambda r: (f"GRANTED, credential {r['credential']['credentialId'][:8]}…, 60 s" if r["decision"] == "GRANTED"  # noqa: E731
                      else f"DENIED ({r['reasonCode']})")
    door = lambda r: "OK: relay energised, door unlocked" if r.ok else f"refused ({r.reason.name})"  # noqa: E731
    step = lambda n, t: print(f"\n{n}. {t}")  # noqa: E731

    print("CE access flow demo (CE security service over HTTP; backend, phone and door simulated)")

    step(1, "Test User 002 (seed member) walks up to test-door-001")
    r, d = w.phone(2).open(lab, -52)
    show("backend", says(r))
    show("door", door(d))

    step(2, "Someone captured those 80 bytes over the air and replays them")
    show("door", door(w.phone(2).present(lab, r["credential"]["blob"], -50)))

    step(3, "Test User 002 asks for test-door-002 (no grant there)")
    show("backend", says(w.phone(2).request(w.door(102))))

    step(4, "Test User 001 (admin) has a credential but is still 8 m down the corridor")
    r = w.phone(1).request(lab)
    show("backend", says(r))
    show("door", f"{door(w.phone(1).present(lab, r['credential']['blob'], -84))}   (the door measured -84 dBm itself)")

    step(5, "Test Staff 003 fetches a credential, then the admin disables the account")
    w.clock.advance(61_000)
    c = w.phone(3).request(lab)
    show("backend", says(c))
    w.backend.disable_user(uid(3))
    show("admin", "account disabled; door policy_version bumped")
    show("backend", f"new request: {says(w.phone(3).request(lab))}   (immediate)")
    s = lab.sync(w.transport)
    show("door", f"background sync: revocation list v{lab.revocation_version}, {s['uploaded']} log record(s) uploaded")
    show("door", f"the old credential: {door(w.phone(3).present(lab, c['credential']['blob'], -50))}")
    print("             (had the door not synced yet, it would have opened: the documented bounded window)")
    lab.sync(w.transport)

    step(6, "Wi-Fi at the door goes down, then the power is cut")
    lab.online = False
    events = 0
    for _ in range(3):
        w.clock.advance(61_000)
        show("door", f"offline: {door(w.phone(1).open(lab, -50)[1])}")
        events += 1
    show("door", f"{len(lab.queue)} records waiting in flash: POWER CUT")
    lab = w.door(101)
    lab.online = False
    show("door", f"rebooted (boot #{lab.boot_id}); {len(lab.queue)} records recovered; revocation list v{lab.revocation_version} kept")
    for _ in range(2):
        w.clock.advance(61_000)
        res = w.phone(1).open(lab, -50)[1]
        show("door", f"offline: {door(res)}   flagged for review: {res.offline}")
        events += 1
    lab.online = True
    s = lab.sync(w.transport)
    show("door", f"Wi-Fi back: {events} events offline, {s['uploaded']} stored in access_events, {s['duplicates']} duplicates")

    w.clock.set_wall(datetime(2026, 10, 7, 15, 30, tzinfo=timezone.utc))
    step(7, "Test Student 004 tries test-door-001 at 18:30, after the 09:00-17:00 window")
    show("backend", says(w.phone(4).request(lab)))

    step(8, "What the backend's tables now hold")
    ev = w.backend.db["access_events"]
    show("events", "  ".join(f"{k}x{v}" for k, v in Counter(e["reason_code"] for e in ev).items()))
    show("", f"{sum(e['offline_review_required'] for e in ev)} event(s) flagged for mandatory review (approved offline)")
    show("", f"{sum(e['time_source'] == 'server_receipt' for e in ev)} event(s) without device time (queued across the power cut)")
    issued = Counter(r["credential_status"] for r in w.backend.db["credential_issuances"])
    show("issuances", "  ".join(f"{k}x{v}" for k, v in issued.items()))
    print("\nDone.")


if __name__ == "__main__":
    main()
