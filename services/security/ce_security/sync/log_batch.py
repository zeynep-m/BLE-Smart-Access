"""Door access-log batches (CE-T13).

The door uploads its queued records in batches signed with its own key. The CE
service verifies the batch and turns each record into a row for the backend's
``access_events`` table. Storage and de-duplication stay in the backend:
``UNIQUE (device_id, device_sequence)`` with ``INSERT ... ON CONFLICT DO NOTHING``.
After a successful insert the backend returns ``ack_up_to`` to the door, which
then drops those records from flash.

The door has no wall clock. Each record carries (boot_id, uptime_ms) and the
batch carries the door's current (boot_id, uptime_ms). For records from the
current boot the time is reconstructed from the server's receipt time
(time_source "device_uptime"). Records queued before a power cut cannot be
placed in time; they get the receipt time and time_source "server_receipt" so
the NOT NULL column can still be filled (see docs/architecture/ce-schema-requests.md).
"""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta

from ..protocol.keys import MacLabel, canonical_uuid, mac_hex, verify_mac_hex

# Fixed namespace so event_id = uuid5(namespace, "<device_id>:<seq>") is the
# same every time the same record is uploaded: retries are idempotent.
EVENT_NAMESPACE = uuid.UUID("6f0f5c1e-2b7a-4c55-9a43-0c3e5d1b7a10")
DECISIONS = {"granted", "denied"}


def event_id_for(device_id: str, seq: int) -> str:
    return str(uuid.uuid5(EVENT_NAMESPACE, f"{canonical_uuid(device_id)}:{seq}"))


def sign_log_batch(body: str, door_key: bytes) -> str:
    return mac_hex(door_key, MacLabel.LOG_BATCH, body)


@dataclass
class VerifiedBatch:
    ok: bool
    reason: str | None = None
    ack_up_to: int = 0
    events: list[dict] = field(default_factory=list)


def verify_log_batch(body: str, tag: str, door_key: bytes, door_id: str, device_id: str,
                     received_at: datetime) -> VerifiedBatch:
    if not verify_mac_hex(door_key, MacLabel.LOG_BATCH, body, tag):
        return VerifiedBatch(False, "BAD_TAG")
    try:
        batch = json.loads(body)
    except ValueError:
        return VerifiedBatch(False, "BAD_BODY")
    if (not isinstance(batch, dict) or batch.get("type") != "log-batch"
            or batch.get("door_id") != canonical_uuid(door_id)
            or not isinstance(batch.get("records"), list)
            or not isinstance(batch.get("boot_id"), int) or not isinstance(batch.get("uptime_ms"), int)):
        return VerifiedBatch(False, "BAD_BODY")

    events, ack = [], 0
    for r in batch["records"]:
        if (not isinstance(r, dict) or not isinstance(r.get("seq"), int) or r["seq"] < 1
                or r.get("event") not in DECISIONS or not isinstance(r.get("boot_id"), int)
                or not isinstance(r.get("reason"), str)):
            return VerifiedBatch(False, "BAD_RECORD")
        ack = max(ack, r["seq"])
        same_boot = r["boot_id"] == batch["boot_id"] and isinstance(r.get("uptime_ms"), int)
        occurred = (received_at - timedelta(milliseconds=batch["uptime_ms"] - r["uptime_ms"])
                    if same_boot else received_at)
        events.append({
            "event_id": event_id_for(device_id, r["seq"]),
            "door_id": canonical_uuid(door_id),
            "device_id": canonical_uuid(device_id),
            "device_sequence": r["seq"],
            "user_id": r.get("user_id"),
            "credential_ref": r.get("credential_id"),
            "decision": r["event"],
            "reason_code": r["reason"],
            "occurred_at_device": occurred.isoformat(),
            "time_source": "device_uptime" if same_boot else "server_receipt",
            "rssi_dbm": r.get("rssi"),
            "offline_review_required": bool(r.get("offline", False)),
            "device_boot_id": r["boot_id"],
        })
    return VerifiedBatch(True, None, ack, events)
