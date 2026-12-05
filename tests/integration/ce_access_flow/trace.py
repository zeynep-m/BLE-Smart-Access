"""RANDOM SCENARIO, FULL TRACE.

    python tests/integration/ce_access_flow/trace.py            one random scenario
    python tests/integration/ce_access_flow/trace.py 5          five scenarios + summary
    python tests/integration/ce_access_flow/trace.py seed=42    replay one scenario exactly

Every run invents a person, door, time, distance, delay and possible trouble,
then pushes it through the REAL CE code: the CE security service over HTTP,
the real policy engine, credential signing, the door verification logic and
the log/revocation sync. The backend, the phone and the door are stand-ins
(fake_backend.py, world.py), shaped after the shared schema and contracts.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import random
import sys
import tempfile
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")   # Windows consoles default to cp1252

from world import build_world, uid  # noqa: E402

from ce_security.config import DEV_MASTER_KEY  # noqa: E402
from ce_security.protocol.constants import (  # noqa: E402
    CHALLENGE_PERIOD_MS, CHALLENGE_RING_SIZE, CREDENTIAL_TTL_S, DEFAULT_MAX_SYNC_AGE_MS,
    DEFAULT_RSSI_THRESHOLD_DBM, MAX_SEEN_PER_CHALLENGE, SIGNED_LEN,
)
from ce_security.protocol.credential import decode_credential  # noqa: E402
from ce_security.protocol.keys import derive_door_key  # noqa: E402

TZ = ZoneInfo("Europe/Istanbul")
DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]

# ---------------------------------------------------------------- terminal helpers
COLOR = sys.stdout.isatty() or os.environ.get("FORCE_COLOR")
if os.name == "nt":
    os.system("")                       # enables ANSI colours in the Windows console


def c(code, t):
    return f"\x1b[{code}m{t}\x1b[0m" if COLOR else t


green, red, dim, bold, cyan, yellow, magenta = (lambda t, k=k: c(k, t) for k in ("32", "31", "2", "1", "36", "33", "35"))
out = print


def step(n, system, title):
    out(f"\n{bold(cyan(f'STEP {n}'))} {bold(f'[{system}]')} {title}")


def line(t):
    out(f"   {t}")


def sub(t):
    out(f"      {dim(t)}")


def short(s, n=16):
    s = str(s)
    return s if len(s) <= n else s[:n] + "…"


def meters(rssi):
    return f"≈ {10 ** ((-59 - rssi) / 25):.1f} m by a rough indoor model"


# ---------------------------------------------------------------- people and doors (fake_backend.seed_rows)
PEOPLE = {
    1: "Test User 001 (admin, owner grants on doors 101, 102, 103, any time)",
    2: "Test User 002 (member grant on door 101, any time)",
    3: "Test Staff 003 (staff grants on doors 101 and 102, weekdays 08:00-20:00)",
    4: "Test Student 004 (student grant on door 101, weekdays 09:00-17:00)",
    5: "Test Disabled 005 (account disabled)",
    99: "an unregistered person",
}
DOOR_NAMES = {101: "test-door-001", 102: "test-door-002", 103: "test-door-003 (maintenance)"}


def generate(seed: int) -> dict:
    g = random.Random(seed)
    p = {"user": g.choices([1, 2, 3, 4, 5, 99], weights=[20, 25, 25, 22, 4, 4])[0]}
    p["door"] = g.choices([101, 102, 103], weights=[70, 24, 6])[0]
    p["day"] = g.choices(range(7), weights=[14, 14, 14, 14, 14, 15, 15])[0]
    minutes = g.randint(8 * 60, 19 * 60 + 30) if g.random() < 0.75 else g.randint(6 * 60, 23 * 60 + 30)
    p["time"] = f"{minutes // 60:02d}:{minutes % 60:02d}"
    p["earlier"] = g.choices([0, g.randint(5, 50), g.randint(70, 150)], weights=[85, 8, 7])[0]
    p["revocation"] = g.choices(["none", "before", "after-synced", "after-unsynced"], weights=[92, 3, 2.5, 2.5])[0]
    p["rssi"] = g.choices([g.randint(-68, -42), g.randint(-80, -70), g.randint(-96, -81)], weights=[68, 17, 15])[0]
    p["delay"] = g.choices([g.randint(2, 25), g.randint(26, 58), g.randint(61, 130)], weights=[70, 14, 16])[0]
    p["wrong_door"] = g.random() < 0.04
    p["tamper"] = g.choices(["none", "tamper", "replay"], weights=[90, 4, 6])[0]
    p["door_link"] = g.choices(["synced", "never"], weights=[85, 15])[0]
    p["offline_mode"] = g.choices(["enabled", "disabled"], weights=[70, 30])[0]
    return p


EXPLAIN = {
    "USER_UNKNOWN": "The backend has no such user.",
    "USER_INACTIVE": "The account is disabled.",
    "USER_REVOKED": "The user carries an emergency revocation flag.",
    "DOOR_UNKNOWN": "No such door, or it is disabled / in maintenance / has no active device (the detail says which).",
    "NO_PERMISSION": "No active grant for this user and door is valid at this moment (or its schedule is malformed: fail closed).",
    "OUTSIDE_SCHEDULE": "A grant exists, but not for this day or time.",
    "OUTSTANDING_CREDENTIAL": f"The user already holds an unexpired credential ({CREDENTIAL_TTL_S} s). One at a time.",
    "TOO_FAR": f"The door's own radio measured a signal weaker than {DEFAULT_RSSI_THRESHOLD_DBM} dBm.",
    "WRONG_DOOR": "The credential was made for another door; every door accepts only its own.",
    "STALE_CHALLENGE": "Too much time between asking the backend and reaching the door; the challenge rotated out.",
    "BAD_SIGNATURE": "The credential was altered after the CE service signed it.",
    "REVOKED": "The user is on this door's downloaded revocation list.",
    "OFFLINE_NOT_ALLOWED": "The door has not synced recently and its offline mode is disabled.",
    "REPLAYED": "This exact credential was already used once; credentials are single-use.",
    "RATE_LIMITED": "Too many credentials against one challenge; the door fails closed.",
    "BAD_FORMAT": "Not a valid credential.",
}

POLICY_LABELS = [
    ("INVALID_REQUEST", "request is well-formed"),
    ("USER_UNKNOWN", "user exists"),
    ("USER_INACTIVE", "account is active"),
    ("USER_REVOKED", "no emergency revocation"),
    ("DOOR_UNKNOWN", "door exists, is active and has an active device"),
    ("NO_PERMISSION", "an active grant with a readable schedule is valid right now"),
    ("OUTSIDE_SCHEDULE", "day and time are inside the schedule"),
    ("OUTSTANDING_CREDENTIAL", "user holds no unexpired credential"),
]
DOOR_LABELS = [
    ("BAD_FORMAT", "valid 80-byte credential"),
    ("TOO_FAR", f"close enough (≥ {DEFAULT_RSSI_THRESHOLD_DBM} dBm)"),
    ("WRONG_DOOR", "made for this door"),
    ("STALE_CHALLENGE", "challenge still recent"),
    ("BAD_SIGNATURE", "signature genuine"),
    ("REVOKED", "not on the door's revocation list"),
    ("OFFLINE_NOT_ALLOWED", "offline policy allows it"),
    ("REPLAYED", "not used before"),
    ("RATE_LIMITED", "door not overloaded"),
]


def schedule_text(rule):
    if not rule:
        return "any time"
    days = ",".join(d.capitalize() for d in rule.get("days", []))
    return f"{days} {rule.get('startTime')}-{rule.get('endTime')}"


def checks(labels, failed, detail):
    stopped = False
    for reason, label in labels:
        if stopped:
            line(dim(f"·  {label}   (not reached)"))
            continue
        if reason == failed:
            line(red(f"✘  {label}   → {reason}"))
            stopped = True
        else:
            line(green(f"✔  {label}"))
        if detail.get(reason):
            sub(detail[reason])


def print_ce_call(call, body_note=None):
    line(f"{yellow('HTTP ▶')} {bold(call.method + ' ' + call.path)}   {dim('X-Internal-Token: ***')}")
    shown = json.dumps(call.body, default=str)
    sub(f"body: {short(shown, 400)}")
    if body_note:
        sub(body_note)
    status = green(str(call.status)) if call.status < 400 else red(str(call.status))
    line(f"{yellow('HTTP ◀')} {status}   {dim(short(json.dumps(call.response, default=str), 220))}")


def print_timeline(be):
    for kind, item in be.timeline:
        if kind == "db":
            print_db([item])
        else:
            print_ce_call(item)
    be.timeline.clear()


def print_db(entries):
    if not entries:
        line(dim("(no database access)"))
    for e in entries:
        q, _, r = e.partition("  -> ")
        line(f"{magenta('DB ▶')} {q}")
        if r:
            sub(f"◀ {r}")


# ---------------------------------------------------------------- one scenario
def run(seed: int, index: int, total: int) -> str:
    p = generate(seed)
    local = datetime.fromisoformat(f"2026-10-05T{p['time']}:00").replace(tzinfo=TZ) + timedelta(days=p["day"])
    at = local.astimezone(ZoneInfo("UTC"))
    w = build_world(Path(tempfile.mkdtemp(prefix="ce-trace-")), start=at - timedelta(seconds=max(p["earlier"], 0)))
    be = w.backend
    user_id, door_n = uid(p["user"]), p["door"]
    door = w.door(door_n, offline_mode=p["offline_mode"])
    other_n = 102 if door_n != 102 else 101
    other = w.door(other_n, name="other", offline_mode="enabled")
    phone = w.phone(p["user"])

    out("\n" + bold("━" * 78))
    out(bold(f"SCENARIO {index} of {total}") + dim(f'   (seed {seed}: "trace.py seed={seed}" replays it exactly)'))
    out(bold("━" * 78))
    out(bold(f"{PEOPLE[p['user']]}"))
    out(bold(f"walks up to door {door_n} ({DOOR_NAMES[door_n]}), {DAYS[p['day']]} {p['time']} Istanbul"))
    out(dim("Random inputs:"))
    line(f"signal measured by the door: {bold(str(p['rssi']) + ' dBm')} {dim('(' + meters(p['rssi']) + ')')}")
    line(f"time from asking the backend to reaching the door: {bold(str(p['delay']) + ' s')}")
    line(f"earlier credential request: {'none' if not p['earlier'] else bold(str(p['earlier']) + ' s ago')}")
    line(f"admin disables the account: {bold(p['revocation']) if p['revocation'] != 'none' else 'no'}")
    line(f"door connectivity: {bold('synced just now' if p['door_link'] == 'synced' else 'has not synced since boot')}"
         f", offline mode: {bold(p['offline_mode'])}")
    trouble = [x for x in [p["wrong_door"] and f"handed to door {other_n} instead",
                           p["tamper"] == "tamper" and "credential altered in transit",
                           p["tamper"] == "replay" and "credential sent a second time"] if x]
    line(f"suspicious: {bold(', '.join(trouble)) if trouble else 'nothing'}")

    try:
        # ---- background ----
        if p["door_link"] == "synced":
            door.sync(w.transport)
        other.sync(w.transport)
        if p["earlier"]:
            phone.request(door)
            w.clock.advance(p["earlier"] * 1000)
            if p["door_link"] == "synced":
                door.sync(w.transport)
        if p["revocation"] == "before":
            be.disable_user(user_id)
        be.calls.clear()
        be.db_log.clear()

        # ---- 1 door advertises ----
        ad = door.advertisement()
        step(1, "DOOR · Bluetooth", f"door {door_n} broadcasts its advertisement")
        line(f"door bleId = {ad['door_ble_id']}")
        line(f"challenge  = {ad['challenge']}   {dim('(16 random bytes, base64url, 22 characters)')}")
        sub(f"random, regenerated by the door every {CHALLENGE_PERIOD_MS // 1000} s from its own timer (no clock); "
            f"the last {CHALLENGE_RING_SIZE} are accepted")

        # ---- 2 phone -> backend ----
        step(2, "PHONE → BACKEND · HTTPS (Software's API)", "credential request")
        line(f"{yellow('HTTP ▶')} {bold('POST /api/v1/access/credentials')}")
        sub(f"Authorization: Bearer <JWT of user {short(user_id, 13)}>")
        door_uuid = be._one("doors", ble_id=ad["door_ble_id"])["door_id"]      # the app learns it from GET /me/doors
        sub(f'body: {{"doorId": "{door_uuid}", "deviceChallenge": "{ad["challenge"]}"}}')
        sub("the user id comes from the verified JWT, never from the body")
        resp = be.request_credential(user_id, door_uuid, ad["challenge"])
        reads = [e for e in be.db_log if e.startswith("SELECT")]
        writes = [e for e in be.db_log if not e.startswith("SELECT")]

        step(3, "BACKEND ↔ PostgreSQL", "rows the policy engine needs (the CE service never touches the DB)")
        print_db(reads)

        call = be.calls[0]
        step(4, "BACKEND → CE SECURITY SERVICE · internal HTTP", "checkAccess with the context")
        print_ce_call(call)

        step(5, "CE · Access Policy Engine (Python/FastAPI)", "checks, in the order the code runs them")
        ctx = call.body["context"]
        res = call.response
        failed = None if res["decision"] == "GRANTED" else res["reason_code"]
        grants = ctx["grants"]
        detail = {
            "INVALID_REQUEST": "user_id and door_id are UUIDs, device_challenge is 22 base64url characters, bleIds are set",
            "USER_UNKNOWN": "users row found" if ctx["user"] else "no users row",
            "USER_INACTIVE": ctx["user"] and f"account_status = {ctx['user']['account_status']}",
            "USER_REVOKED": "revoked = false",
            "DOOR_UNKNOWN": (f"door_status = {ctx['door']['door_status']}, device_status = {ctx['door']['device_status']}"
                             if ctx["door"] else "no doors row"),
            "NO_PERMISSION": f"{len(grants)} grant(s) for this user and door: "
                             + ("; ".join(f"{g['access_role']} {g['grant_status']}" for g in grants) or "none"),
            "OUTSIDE_SCHEDULE": f"local time {local.strftime('%a %H:%M')}; allowed: "
                                + (" or ".join(schedule_text(g["schedule_rule"]) for g in grants) or "-"),
            "OUTSTANDING_CREDENTIAL": (f"previous credential valid until {ctx['outstanding_credential']['expires_at']}"
                                       if ctx["outstanding_credential"] else "none held"),
        }
        checks(POLICY_LABELS, failed, detail)

        step(6, "CE → BACKEND", "decision")
        if res["decision"] == "GRANTED":
            line(f"GRANTED, credentialId {res['credential']['credential_id']}, expires {res['credential']['expires_at']}")
            sub(f"issuance row: key_id {res['issuance']['key_id']}, policy_version {res['issuance']['policy_version']}, "
                f"challenge_digest {short(res['issuance']['challenge_digest'], 16)}")
        else:
            line(red(f"DENIED {res['reason_code']}") + dim(f"   {res.get('detail', '')}"))

        step(7, "BACKEND ↔ PostgreSQL", "store the issuance (only on ALLOW)")
        print_db(writes)

        step(8, "BACKEND → PHONE", "response")
        if resp["decision"] != "GRANTED":
            line(red(f"HTTP 403  decision=DENIED  reasonCode={resp['reasonCode']}"))
            out("\n" + bold("─" * 78))
            out(red(bold(f"⛔  FINAL: REJECTED by the policy engine ({resp['reasonCode']}).")))
            out(f"   {EXPLAIN.get(resp['reasonCode'], '')}")
            out(dim("   No credential was issued, so nothing is sent to the door."))
            out(bold("─" * 78))
            return f"REJECTED by policy ({resp['reasonCode']})"
        line(f"HTTP 201  decision={green('GRANTED')}  credential.blob={short(resp['credential']['blob'], 40)}")

        # ---- 9 credential ----
        blob = resp["credential"]["blob"]
        cred = base64.urlsafe_b64decode(blob + "=" * (-len(blob) % 4))
        f = decode_credential(cred)
        step(9, "CREDENTIAL", "what is inside the 80 bytes")
        hx = lambda a, b: cred[a:b].hex()  # noqa: E731
        line(f"version   {hx(0, 1)}   flags {hx(1, 2)}")
        line(f"user bleId {hx(2, 6)}   = {f.user_ble_id}")
        line(f"door bleId {hx(6, 10)}   = {f.door_ble_id}")
        line(f"challenge  {hx(10, 26)}   {dim('(from the advertisement)')}")
        line(f"nonce      {hx(26, 42)}   = credentialId")
        line(f"issued_at  {hx(42, 46)} = {f.issued_at}    ttl {hx(46, 48)} = {f.ttl_seconds} s")
        line(f"tag        {hx(48, 80)}")
        key = derive_door_key(DEV_MASTER_KEY, ad["door_ble_id"])
        sub(f"tag = HMAC-SHA256(door_key, first {SIGNED_LEN} bytes); door_key = HMAC(master, \"ce-door-key/v1/<door bleId>\") "
            f"= {short(key.hex(), 16)} (only this door and the CE service know it)")

        if p["revocation"] in ("after-synced", "after-unsynced"):
            step("9b", "ADMIN DASHBOARD → BACKEND", "meanwhile the admin disables this account")
            be.timeline.clear()
            be.disable_user(user_id)
            print_timeline(be)
            if p["revocation"] == "after-synced":
                be.timeline.clear()
                door.sync(w.transport)
                line(bold("door background sync runs now:"))
                print_timeline(be)
                sub(f"door now holds revocation list v{door.revocation_version}: {sorted(door.revoked)}")
            else:
                line(yellow(f"the door has not synced yet; it still holds list v{door.revocation_version}"))
        if p["tamper"] == "tamper":
            cred = bytearray(cred)
            cred[5] ^= 0x01
            cred = bytes(cred)
            step("9c", "ATTACKER", "flips one bit in the user bleId field on the way")
        w.clock.advance(p["delay"] * 1000)
        target = other if p["wrong_door"] else door

        def attempt(n, label):
            fl = decode_credential(cred)
            entry = target.ring.find(fl.challenge) if fl else None
            epoch_now = target.uptime_ms() // CHALLENGE_PERIOD_MS
            tag_now = hmac.new(target.door_key, cred[:SIGNED_LEN], hashlib.sha256).hexdigest()
            age = target.sync_age_ms()
            detail = {
                "BAD_FORMAT": f"{len(cred)} bytes, version 0x{cred[0]:02x}",
                "TOO_FAR": f"door measured {p['rssi']} dBm ({meters(p['rssi'])})",
                "WRONG_DOOR": f"credential door bleId {fl.door_ble_id if fl else '?'}, this door {target.door_ble_id}",
                "STALE_CHALLENGE": (f"challenge from period #{entry.epoch}, now #{epoch_now}" if entry else
                                    f"challenge not among the last {CHALLENGE_RING_SIZE} ({p['delay']} s later)"),
                "BAD_SIGNATURE": f"door recomputed {short(tag_now)}, credential carries {short(cred[SIGNED_LEN:].hex())}",
                "REVOKED": f"list v{target.revocation_version}: {len(target.revoked)} user(s); "
                           f"{'user IS on it' if fl and fl.user_ble_id in target.revoked else 'user not on it'}",
                "OFFLINE_NOT_ALLOWED": f"last sync {'never (since boot)' if age is None else f'{age // 1000} s ago'}; "
                                       f"offline after {DEFAULT_MAX_SYNC_AGE_MS // 60000} min; mode {target.offline_mode}",
                "REPLAYED": f"nonce {short(fl.nonce.hex(), 8) if fl else '?'} "
                            f"{'ALREADY used' if entry and fl and fl.nonce in entry.seen else 'never seen'}",
                "RATE_LIMITED": f"{len(entry.seen) if entry else 0} of {MAX_SEEN_PER_CHALLENGE} slots used",
            }
            step(n, f"DOOR {target.door_ble_id} · BLE + its own radio", label)
            r = target.present(cred, p["rssi"])
            checks(DOOR_LABELS, None if r.ok else r.reason.name, detail)
            return r

        r = attempt(10, f"the phone writes the credential ({p['delay']} s later)")
        if p["tamper"] == "replay" and r.ok:
            line(green("first use: the door opens."))
            step("10b", "ATTACKER", "re-sends the very same bytes")
            r = attempt("10c", "second presentation of the same credential")

        step(11, f"DOOR {target.door_ble_id}", "action and flash record")
        line(green("relay energised, lock open for 5 s") if r.ok else red("relay stays off"))
        line(f"flash log: {json.dumps(target.queue.peek(len(target.queue))[-1])}")

        step(12, "DOOR → BACKEND → CE · background sync", "revocation list + log upload")
        be.timeline.clear()
        target.online = True
        s = target.sync(w.transport)
        print_timeline(be)
        line(f"uploaded {s['uploaded']} record(s), {s['duplicates']} duplicate(s)")

        out("\n" + bold("─" * 78))
        if r.ok:
            out(green(bold("✅  FINAL: ACCEPTED. The door opens.")))
            if r.offline:
                out(yellow("   ⚠ accepted while the door was offline: the event is flagged for mandatory review."))
            if p["revocation"] == "after-unsynced":
                out(yellow("   ⚠ the account was disabled, but the door had not synced yet (bounded window)."))
            verdict = "ACCEPTED" + (" (offline, flagged)" if r.offline else "")
        else:
            out(red(bold(f"⛔  FINAL: REJECTED by the door ({r.reason.name}).")))
            out(f"   {EXPLAIN.get(r.reason.name, '')}")
            verdict = f"REJECTED by door ({r.reason.name})"
        out(bold("─" * 78))
        return verdict
    finally:
        pass


def main() -> None:
    args = sys.argv[1:]
    seed_arg = next((a for a in args if a.startswith("seed=")), None)
    count = 1 if seed_arg else max(1, min(50, int(next((a for a in args if a.isdigit()), "1"))))
    base = int(seed_arg[5:]) if seed_arg else random.randrange(1_000_000)
    results = [(base + i, run(base + i, i + 1, count)) for i in range(count)]
    if count > 1:
        out("\n" + bold("SUMMARY"))
        for s, v in results:
            out(f"  seed {s:<8} {green(v) if v.startswith('ACCEPTED') else red(v)}")
    out(dim("\nRun again for new random scenarios, or add a number to see several at once."))


if __name__ == "__main__":
    main()
