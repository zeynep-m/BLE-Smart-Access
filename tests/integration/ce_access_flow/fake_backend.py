"""Stand-in for the Software team's Node.js backend, until it exists.

It is NOT the backend. It does only what the CE contracts expect the backend
to do, so the CE services can be tested end to end:

* keeps the tables of services/backend/migrations/0001_initial_schema.sql in
  memory (same column names, same uniqueness rules);
* on a credential request, reads the rows the CE policy engine needs, calls the
  CE security service over HTTP, and on ALLOW inserts credential_issuances
  (marking expired 'issued' rows first, as docs/architecture/data-model.md says);
* serves the door's two background endpoints by asking the CE service to sign
  the revocation list / verify the log batch, then inserting access_events with
  ON CONFLICT (device_id, device_sequence) DO NOTHING semantics.

The real backend replaces this file; contracts/api/ce-security-internal.md is
the interface it must keep.
"""

from __future__ import annotations

import copy
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Callable

INTERNAL_TOKEN = "integration-test-token"


def uid(n: int) -> str:
    return f"00000000-0000-4000-8000-{n:012d}"


WEEKDAYS_8_20 = {"days": [1, 2, 3, 4, 5], "start": "08:00", "end": "20:00", "time_zone": "Europe/Istanbul"}
WEEKDAYS_9_17 = {"days": [1, 2, 3, 4, 5], "start": "09:00", "end": "17:00", "time_zone": "Europe/Istanbul"}
SINCE = "2026-01-01T00:00:00+00:00"
# A credential lives 60 s and a door counts as offline after 10 min, so a revocation
# only needs to stay on a door's list for a while; 24 h is a generous margin that
# keeps lists far below the 256-entry limit.
REVOCATION_LIST_WINDOW = timedelta(hours=24)


def seed_rows() -> dict[str, list[dict]]:
    """database/seed.sql (first rows) plus extra synthetic rows for the scenarios."""
    users = [
        # from database/seed.sql
        {"user_id": uid(1), "display_name": "Test User 001", "system_role": "admin", "account_status": "active", "updated_at": SINCE},
        {"user_id": uid(2), "display_name": "Test User 002", "system_role": "member", "account_status": "active", "updated_at": SINCE},
        # extra synthetic users
        {"user_id": uid(3), "display_name": "Test Staff 003", "system_role": "member", "account_status": "active", "updated_at": SINCE},
        {"user_id": uid(4), "display_name": "Test Student 004", "system_role": "member", "account_status": "active", "updated_at": SINCE},
        {"user_id": uid(5), "display_name": "Test Disabled 005", "system_role": "member", "account_status": "disabled", "updated_at": SINCE},
    ]
    doors = [
        {"door_id": uid(101), "display_name": "test-door-001", "door_status": "active"},
        {"door_id": uid(102), "display_name": "test-door-002", "door_status": "active"},
        {"door_id": uid(103), "display_name": "test-door-003", "door_status": "maintenance"},
    ]
    devices = [
        {"device_id": uid(201), "door_id": uid(101), "device_status": "active", "key_id": "ce-door-key/v2", "policy_version": 1},
        {"device_id": uid(202), "door_id": uid(102), "device_status": "active", "key_id": "ce-door-key/v2", "policy_version": 1},
        {"device_id": uid(203), "door_id": uid(103), "device_status": "maintenance", "key_id": "ce-door-key/v2", "policy_version": 1},
    ]
    g = lambda n, user, door, role, rule: {  # noqa: E731
        "grant_id": uid(n), "user_id": uid(user), "door_id": uid(door), "access_role": role,
        "grant_status": "active", "valid_from": SINCE, "valid_until": None, "schedule_rule": rule, "revoked_at": None}
    grants = [
        g(301, 1, 101, "owner", {}),             # seed.sql: admin, schema default schedule
        g(302, 2, 101, "member", {}),            # seed.sql
        g(310, 1, 102, "owner", {}),
        g(311, 1, 103, "owner", {}),
        g(320, 3, 101, "staff", WEEKDAYS_8_20),
        g(321, 3, 102, "staff", WEEKDAYS_8_20),
        g(330, 4, 101, "student", WEEKDAYS_9_17),
        g(340, 5, 101, "member", {}),
    ]
    return {"users": users, "doors": doors, "door_devices": devices, "access_grants": grants,
            "credential_issuances": [], "access_events": []}


@dataclass
class Call:
    """One backend -> CE HTTP exchange, kept so demos can show it."""
    method: str
    path: str
    body: dict
    status: int
    response: dict


@dataclass
class FakeBackend:
    ce: object                                    # FastAPI TestClient (or httpx.Client) for the CE service
    now: Callable[[], datetime]
    db: dict = field(default_factory=seed_rows)
    calls: list[Call] = field(default_factory=list)
    db_log: list[str] = field(default_factory=list)
    timeline: list = field(default_factory=list)     # ('db', text) | ('ce', Call), in order

    # ---- helpers -------------------------------------------------------------
    def _ce(self, path: str, body: dict) -> tuple[int, dict]:
        r = self.ce.post(path, json=body, headers={"X-Internal-Token": INTERNAL_TOKEN})
        call = Call("POST", path, copy.deepcopy(body), r.status_code, r.json())
        self.calls.append(call)
        self.timeline.append(("ce", call))
        return r.status_code, r.json()

    def _q(self, text: str) -> None:
        self.db_log.append(text)
        self.timeline.append(("db", text))

    def _one(self, table: str, **where) -> dict | None:
        return next((r for r in self.db[table] if all(r.get(k) == v for k, v in where.items())), None)

    def _device_for(self, door_id: str) -> dict | None:
        return self._one("door_devices", door_id=door_id)

    # ---- mobile app endpoint: POST /api/v1/access/credentials -------------------
    def request_credential(self, jwt_user_id: str, door_id: str, challenge: str) -> dict:
        """jwt_user_id comes from the verified session token, never from the app's body."""
        door_id = door_id.lower()
        now = self.now()
        user = self._one("users", user_id=jwt_user_id)
        self._q(f"SELECT user_id, account_status FROM users WHERE user_id = '{jwt_user_id}'"
                f"  -> {'1 row' if user else '0 rows'}")
        door = self._one("doors", door_id=door_id)
        device = self._device_for(door_id)
        self._q(f"SELECT door_status, device_id, policy_version FROM doors JOIN door_devices WHERE door_id = '{door_id}'"
                f"  -> {'1 row' if door else '0 rows'}")
        grants = [r for r in self.db["access_grants"] if r["user_id"] == jwt_user_id and r["door_id"] == door_id]
        self._q(f"SELECT * FROM access_grants WHERE user_id = '{jwt_user_id}' AND door_id = '{door_id}'"
                f"  -> {len(grants)} row(s)")
        issued = [r for r in self.db["credential_issuances"]
                  if r["user_id"] == jwt_user_id and r["credential_status"] == "issued"]
        self._q(f"SELECT credential_id, expires_at FROM credential_issuances WHERE user_id = '{jwt_user_id}' "
                f"AND credential_status = 'issued'  -> {len(issued)} row(s)")
        newest = max(issued, key=lambda r: r["expires_at"], default=None)

        body = {
            "user_id": jwt_user_id, "door_id": door_id, "challenge": challenge,
            "context": {
                "user": None if user is None else {"user_id": user["user_id"], "account_status": user["account_status"]},
                "door": None if door is None else {"door_id": door_id, "door_status": door["door_status"],
                                                   "device_id": device["device_id"] if device else None,
                                                   "device_status": device["device_status"] if device else None,
                                                   "policy_version": device["policy_version"] if device else 0},
                "grants": [{k: r[k] for k in ("grant_id", "door_id", "access_role", "grant_status",
                                               "valid_from", "valid_until", "schedule_rule")} for r in grants],
                "outstanding_credential": None if newest is None else {
                    "credential_id": newest["credential_id"], "expires_at": newest["expires_at"]},
            },
        }
        status, res = self._ce("/internal/v1/access/check", body)
        if status != 200:
            return {"decision": "DENY", "reason": "SECURITY_SERVICE_ERROR"}
        if res["decision"] == "ALLOW":
            # one transaction: expire old rows, then insert (partial unique index guards the race)
            for r in issued:
                if datetime.fromisoformat(r["expires_at"]) <= now:
                    r["credential_status"] = "expired"
                    self._q(f"UPDATE credential_issuances SET credential_status = 'expired' WHERE credential_id = '{r['credential_id']}'")
            if any(r["credential_status"] == "issued" for r in issued):
                self._q("INSERT credential_issuances  -> unique violation (one_issued_credential_per_user_idx)")
                return {"decision": "DENY", "reason": "OUTSTANDING_CREDENTIAL"}
            row = {**res["issuance"], "credential_status": "issued", "consumed_at": None}
            row["issued_at"] = res["issuance"]["issued_at"]
            self.db["credential_issuances"].append(row)
            self._q(f"INSERT INTO credential_issuances (credential_id = '{row['credential_id']}', status 'issued')")
        return {k: res[k] for k in ("decision", "reason", "credential", "credential_id", "expires_at") if k in res}

    # ---- admin dashboard endpoint ------------------------------------------------
    def disable_user(self, user_id: str) -> None:
        """Admin disables an account: no new credentials at once, and every door
        the user had access to gets a new revocation-list version."""
        user = self._one("users", user_id=user_id)
        if user is None:
            self._q(f"UPDATE users SET account_status = 'disabled' WHERE user_id = '{user_id}'  -> 0 rows")
            return
        user["account_status"], user["updated_at"] = "disabled", self.now().isoformat()
        self._q(f"UPDATE users SET account_status = 'disabled' WHERE user_id = '{user_id}'")
        doors = {g["door_id"] for g in self.db["access_grants"] if g["user_id"] == user_id}
        for dev in self.db["door_devices"]:
            if dev["door_id"] in doors:
                dev["policy_version"] += 1
        self._q(f"UPDATE door_devices SET policy_version = policy_version + 1 WHERE door_id IN ({len(doors)} doors)")

    def revocation_user_ids(self, door_id: str) -> list[str]:
        """Users with a grant on this door whose account was disabled, or whose grant
        was revoked, within REVOCATION_LIST_WINDOW (contracts/offline-sync)."""
        since = self.now() - REVOCATION_LIST_WINDOW
        recent = lambda ts: ts is not None and datetime.fromisoformat(ts) >= since  # noqa: E731
        out = set()
        for g in self.db["access_grants"]:
            if g["door_id"] != door_id:
                continue
            user = self._one("users", user_id=g["user_id"])
            if (g["grant_status"] == "revoked" and recent(g.get("revoked_at"))) or (
                    user and user["account_status"] != "active" and recent(user.get("updated_at"))):
                out.add(g["user_id"])
        return sorted(out)

    # ---- door endpoints (background sync) -------------------------------------------
    def door_revocations(self, door_id: str, nonce: str) -> tuple[str, str]:
        device = self._device_for(door_id)
        ids = self.revocation_user_ids(door_id)
        self._q(f"SELECT revoked users for door '{door_id}'  -> {len(ids)} user(s), policy_version {device['policy_version']}")
        status, res = self._ce("/internal/v1/revocation-lists/sign",
                               {"door_id": door_id, "version": device["policy_version"], "user_ids": ids, "nonce": nonce})
        if status != 200:
            raise RuntimeError(f"sign failed: {res}")
        return res["body"], res["tag"]

    def door_logs(self, door_id: str, body: str, tag: str) -> dict:
        device = self._device_for(door_id)
        status, res = self._ce("/internal/v1/log-batches/verify", {
            "door_id": door_id, "device_id": device["device_id"], "body": body, "tag": tag,
            "received_at": self.now().isoformat()})
        if status != 200:
            raise RuntimeError(f"log batch refused: {res}")
        accepted = duplicates = 0
        for e in res["events"]:
            if self._one("access_events", device_id=e["device_id"], device_sequence=e["device_sequence"]):
                duplicates += 1
                continue
            self.db["access_events"].append({**e, "received_at_server": self.now().isoformat()})
            accepted += 1
            if e["credential_ref"] and e["decision"] == "granted":
                c = self._one("credential_issuances", credential_id=e["credential_ref"])
                if c and c["credential_status"] in ("issued", "expired"):
                    c["credential_status"], c["consumed_at"] = "consumed", e["occurred_at_device"]
        self._q(f"INSERT INTO access_events ... ON CONFLICT (device_id, device_sequence) DO NOTHING"
                f"  -> {accepted} inserted, {duplicates} duplicate(s)")
        device["last_event_sequence"] = max(device.get("last_event_sequence", 0), res["ack_up_to"])
        device["last_sync_at"] = self.now().isoformat()
        return {"ack_up_to": res["ack_up_to"], "accepted": accepted, "duplicates": duplicates}


class DoorTransport:
    """What the ESP32-C3 firmware's HTTPS client does, pointed at the fake backend."""

    def __init__(self, backend: FakeBackend):
        self.backend = backend

    def fetch_revocations(self, door_id: str, nonce: str) -> tuple[str, str]:
        return self.backend.door_revocations(door_id, nonce)

    def push_logs(self, door_id: str, body: str, tag: str) -> dict:
        return self.backend.door_logs(door_id, body, tag)


def utc(*args) -> datetime:
    return datetime(*args, tzinfo=timezone.utc)
