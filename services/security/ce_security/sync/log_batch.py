"""Door access-log batches (CE-T13).

The door uploads its queued records in batches signed with its own key. The CE
service verifies the batch and turns each record into a row for the backend's
``access_events`` table. Storage and de-duplication stay in the backend:
``UNIQUE (device_id, device_sequence)`` with ``INSERT ... ON CONFLICT DO NOTHING``.
After a successful insert the backend answers the door with
``{accepted, duplicates, ackUpTo}`` and the header ``X-CE-Tag: <ack_tag>``; the
door drops those records from flash only if ack_tag verifies (OQ-13): an
attacker on the door's Wi-Fi who drops the upload cannot forge "stored".
ack_tag = HMAC(door_key, "ce-logack/v1\n<door bleId>\n<ackUpTo>\n<hex SHA-256 of the batch body>"),
so it is bound to that exact batch and cannot be replayed for another one.

Wire format = `LogBatch` of the shared API contract (camelCase), plus the
optional record field ``offline`` proposed in
docs/architecture/ce-contract-proposals.md:

    {"type":"log-batch","doorId":101,"bootId":7,"uptimeMs":812345,"records":[
       {"seq":42,"bootId":7,"uptimeMs":800000,"event":"GRANTED","reason":"OK",
        "userId":5,"credentialId":"<32 hex>","rssi":-58,"offline":false}]}

The door has no wall clock. Each record carries (bootId, uptimeMs) and the
batch carries the door's current (bootId, uptimeMs). For records from the
current boot the time is reconstructed from the server's receipt time
(time_source "device_uptime"). Records queued before a power cut cannot be
placed in time; they get the receipt time and time_source "server_receipt" so
the NOT NULL column can still be filled (see docs/architecture/ce-schema-requests.md).
The API's `AccessLog.occurredAt` may then be shown as approximate.

User ids in the records are `bleId`s; the backend maps them to users.user_id.
"""

from __future__ import annotations

import hashlib
import json
import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta

from ..protocol.keys import MacLabel, canonical_uuid, credential_id_to_uuid, check_ble_id, mac_hex, verify_mac_hex

# Fixed namespace so event_id = uuid5(namespace, "<device_id>:<seq>") is the
# same every time the same record is uploaded: retries are idempotent.
EVENT_NAMESPACE = uuid.UUID("6f0f5c1e-2b7a-4c55-9a43-0c3e5d1b7a10")
DECISIONS = {"GRANTED", "DENIED"}
_CRED_ID = re.compile(r"^[0-9a-f]{32}$")


def event_id_for(device_id: str, seq: int) -> str:
    return str(uuid.uuid5(EVENT_NAMESPACE, f"{canonical_uuid(device_id)}:{seq}"))


def sign_log_batch(body: str, door_key: bytes) -> str:
    return mac_hex(door_key, MacLabel.LOG_BATCH, body)


def _ack_data(door_ble_id: int, body: str | bytes, ack_up_to: int) -> str:
    raw = body.encode() if isinstance(body, str) else body
    return f"{door_ble_id}\n{ack_up_to}\n{hashlib.sha256(raw).hexdigest()}"


def sign_log_ack(door_ble_id: int, body: str | bytes, ack_up_to: int, door_key: bytes) -> str:
    """CE side: tag of the ack for exactly this batch."""
    return mac_hex(door_key, MacLabel.LOG_ACK, _ack_data(door_ble_id, body, ack_up_to))


def verify_log_ack(door_ble_id: int, body: str | bytes, ack_up_to: object, tag: str | None, door_key: bytes) -> bool:
    """Door side: is this "stored up to ack_up_to" really from the backend, for the batch I sent?"""
    if not isinstance(ack_up_to, int) or isinstance(ack_up_to, bool) or ack_up_to < 0:
        return False
    return verify_mac_hex(door_key, MacLabel.LOG_ACK, _ack_data(door_ble_id, body, ack_up_to), tag)


@dataclass
class VerifiedBatch:
    ok: bool
    reason: str | None = None
    ack_up_to: int = 0
    events: list[dict] = field(default_factory=list)
    ack_tag: str | None = None            # X-CE-Tag for the backend's LogBatchAck (OQ-13)


def _int(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def verify_log_batch(body: str, tag: str, door_key: bytes, door_ble_id: int, device_id: str,
                     received_at: datetime) -> VerifiedBatch:
    """`device_id` is the door_devices.device_id UUID the backend authenticated the upload for."""
    if not verify_mac_hex(door_key, MacLabel.LOG_BATCH, body, tag):
        return VerifiedBatch(False, "BAD_TAG")
    try:
        batch = json.loads(body)
    except ValueError:
        return VerifiedBatch(False, "BAD_BODY")
    if (not isinstance(batch, dict) or batch.get("type") != "log-batch"
            or batch.get("doorId") != door_ble_id
            or not isinstance(batch.get("records"), list)
            or not _int(batch.get("bootId")) or not _int(batch.get("uptimeMs"))):
        return VerifiedBatch(False, "BAD_BODY")

    events, ack = [], 0
    for r in batch["records"]:
        if (not isinstance(r, dict) or not _int(r.get("seq")) or r["seq"] < 1
                or r.get("event") not in DECISIONS or not _int(r.get("bootId"))
                or not isinstance(r.get("reason"), str)):
            return VerifiedBatch(False, "BAD_RECORD")
        user = r.get("userId")
        cred = r.get("credentialId")
        rssi = r.get("rssi")
        try:
            if user is not None:
                check_ble_id(user)
        except ValueError:
            return VerifiedBatch(False, "BAD_RECORD")
        if cred is not None and not (isinstance(cred, str) and _CRED_ID.match(cred)):
            return VerifiedBatch(False, "BAD_RECORD")
        if rssi is not None and not (isinstance(rssi, (int, float)) and not isinstance(rssi, bool)):
            return VerifiedBatch(False, "BAD_RECORD")
        ack = max(ack, r["seq"])
        same_boot = r["bootId"] == batch["bootId"] and _int(r.get("uptimeMs"))
        occurred = (received_at - timedelta(milliseconds=batch["uptimeMs"] - r["uptimeMs"])
                    if same_boot else received_at)
        events.append({
            "event_id": event_id_for(device_id, r["seq"]),
            "device_id": canonical_uuid(device_id),
            "door_ble_id": door_ble_id,
            "device_sequence": r["seq"],
            "user_ble_id": user,                       # backend: users.ble_id -> users.user_id
            "credential_ref": credential_id_to_uuid(cred) if cred else None,   # same nonce as credential_issuances.credential_id
            "decision": r["event"].lower(),            # access_events.decision: 'granted' | 'denied'
            "reason_code": r["reason"],
            "occurred_at_device": occurred.isoformat(),
            "time_source": "device_uptime" if same_boot else "server_receipt",
            "rssi_dbm": None if rssi is None else int(round(rssi)),
            "offline_review_required": bool(r.get("offline", False)) and r["event"] == "GRANTED",   # approved offline: review is mandatory
            "device_boot_id": r["bootId"],
        })
    return VerifiedBatch(True, None, ack, events, sign_log_ack(door_ble_id, body, ack, door_key))
