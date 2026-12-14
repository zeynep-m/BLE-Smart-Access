"""Test helper: drives CE's DoorSimulator (services/security, ce_security.sim.door) for backend end-to-end tests.

One JSON command per line on stdin, one JSON answer per line on stdout. The door syncs with the backend over
HTTP exactly as the firmware would (signed revocation fetch, signed list, signed log batches), and its clock is
simulated so a test can let challenges rotate or the door go offline without waiting.

    {"op": "init", "bleId": 7, "keyHex": "...", "dir": "/tmp/x", "backendUrl": "http://localhost:3000"}
    {"op": "challenge"}                       -> {"challenge": "<base64url>"}
    {"op": "present", "blob": "<base64url>", "rssi": -60}   -> {"ok": true, "reason": "OK", "offline": false}
    {"op": "sync"}                            -> {"ok": true, "reason": null, "revokedUserIds": [..]}
    {"op": "advance", "ms": 61000}            -> {"offline": false}
    {"op": "reboot"}                          -> {"bootId": 2}   (power cut: same storage, new boot, queue kept)
    {"op": "network", "up": false}            -> {"ok": true}    (Wi-Fi down/up; kept across reboots)
    {"op": "dropNextAck"}                     -> {"ok": true}    (the backend stores the next batch, its ack is lost)
    {"op": "queued"}                          -> {"queued": 3}   (records still waiting for upload)

Run with PYTHONPATH=services/security.
"""
import base64
import json
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone

from ce_security.sim.clock import SimClock
from ce_security.sim.door import DoorSimulator


def b64url_decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


class HttpTransport:
    def __init__(self, base_url: str):
        self.base_url = base_url.rstrip("/")
        self.drop_next_ack = False

    def _call(self, method, path, headers, body=None):
        req = urllib.request.Request(self.base_url + path, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:  # noqa: S310 (test backend URL)
                return r.read().decode(), r.headers.get("x-ce-tag")
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"HTTP {e.code} {e.read().decode()[:200]}") from None

    def fetch_revocations(self, door_ble_id, nonce, request_tag):
        return self._call("GET", f"/api/v1/doors/{door_ble_id}/revocations?nonce={nonce}", {"X-CE-Tag": request_tag})

    def push_logs(self, door_ble_id, body, tag):
        text, ack_tag = self._call("POST", f"/api/v1/doors/{door_ble_id}/logs",
                                   {"X-CE-Tag": tag, "Content-Type": "application/json"}, body.encode())
        if self.drop_next_ack:  # the connection drops after the backend stored the batch
            self.drop_next_ack = False
            raise ConnectionError("connection lost before the ack arrived")
        return json.loads(text), ack_tag


def main() -> None:
    door = clock = transport = None
    network_up = True
    for line in sys.stdin:
        cmd = json.loads(line)
        op = cmd["op"]
        if op == "init":
            clock = SimClock(datetime.now(timezone.utc))
            door = DoorSimulator(cmd["bleId"], bytes.fromhex(cmd["keyHex"]), cmd["dir"], clock,
                                 offline_mode=cmd.get("offlineMode", "enabled"))
            transport = HttpTransport(cmd["backendUrl"])
            out = {"ok": True}
        elif op == "challenge":
            out = {"challenge": door.advertisement()["challenge"]}
        elif op == "present":
            r = door.present(b64url_decode(cmd["blob"]), cmd.get("rssi", -60))
            out = {"ok": r.ok, "reason": r.reason.name, "offline": r.offline}
        elif op == "sync":
            r = door.sync(transport)
            out = {"ok": r["ok"], "reason": r.get("reason"), "error": r.get("error"),
                   "uploaded": r.get("uploaded", 0), "duplicates": r.get("duplicates", 0),
                   "revokedUserIds": sorted(door.revoked), "offlineMode": door.offline_mode}
        elif op == "reboot":
            door = DoorSimulator(door.door_ble_id, door.door_key, door.storage_dir, clock,
                                 offline_mode=door.offline_mode)
            door.online = network_up
            out = {"bootId": door.boot_id}
        elif op == "network":
            network_up = bool(cmd["up"])
            door.online = network_up
            out = {"ok": True}
        elif op == "dropNextAck":
            transport.drop_next_ack = True
            out = {"ok": True}
        elif op == "queued":
            out = {"queued": len(door.queue)}
        elif op == "advance":
            clock.advance(int(cmd["ms"]))
            out = {"offline": door.is_offline()}
        else:
            out = {"error": f"unknown op {op}"}
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
