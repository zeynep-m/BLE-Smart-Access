"""Key derivation and labelled MACs.

The CE security service holds one master key. Each door stores only its own
derived key, provisioned once at installation, so a compromised door exposes
its own key and nothing else. The database never stores key material: only
``KEY_ID`` (door_devices.key_id / credential_issuances.key_id).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import uuid

KEY_ID = "ce-door-key/v1"


class MacLabel:
    REVOCATION_LIST = "ce-revlist/v1"
    LOG_BATCH = "ce-logbatch/v1"
    REVOCATION_REQUEST = "ce-revreq/v1"
    LOG_ACK = "ce-logack/v1"                 # backend -> door: the ack of a log upload (OQ-13)     # door -> backend: proves a revocation-list fetch comes from the door (OQ-8)


def canonical_uuid(value: str | uuid.UUID) -> str:
    """Lower-case hyphenated form. Raises ValueError for anything else."""
    return str(value if isinstance(value, uuid.UUID) else uuid.UUID(str(value)))


def credential_id_to_uuid(credential_id: str) -> str:
    """Door/BLE form (32 lower-case hex of the nonce) -> database form (UUID).

    The same 16 nonce bytes: ``credential_issuances.credential_id`` and
    ``access_events.credential_ref`` store the UUID, BLE logs carry the hex.
    """
    if not isinstance(credential_id, str) or not re.fullmatch(r"[0-9a-f]{32}", credential_id):
        raise ValueError("credentialId must be 32 lower-case hex characters")
    return str(uuid.UUID(hex=credential_id))


def credential_uuid_to_id(value: str | uuid.UUID) -> str:
    """Database form (UUID) -> door/BLE form (32 lower-case hex)."""
    return uuid.UUID(canonical_uuid(value)).hex


def b64url_decode_exact(value: str, n_bytes: int) -> bytes:
    """Strict base64url without padding that decodes to exactly n_bytes."""
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        raise ValueError("not base64url")
    raw = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    if len(raw) != n_bytes or base64.urlsafe_b64encode(raw).rstrip(b"=").decode() != value:
        raise ValueError(f"must be exactly {n_bytes} bytes in canonical base64url")
    return raw


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def check_ble_id(value: int) -> int:
    """users.ble_id / doors.ble_id: unsigned 32-bit, never 0."""
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 0xFFFFFFFF:
        raise ValueError("ble id must be an integer in 1..4294967295")
    return value


def derive_door_key(master_key: bytes, door_ble_id: int) -> bytes:
    """32-byte key for one door: HMAC-SHA256(master, "ce-door-key/v1/<bleId>").

    Same derivation as the shared API contract (POST /doors, `doorKey`)."""
    if not isinstance(master_key, (bytes, bytearray)) or len(master_key) < 32:
        raise TypeError("master_key must be at least 32 bytes")
    msg = f"{KEY_ID}/{check_ble_id(door_ble_id)}".encode()
    return hmac.new(bytes(master_key), msg, hashlib.sha256).digest()


def mac_hex(key: bytes, label: str, data: str | bytes) -> str:
    """Labelled MAC for everything that is not a credential (revocation lists,
    log batches). The label separates domains: a signed log batch can never be
    accepted as a revocation list. Credentials are MACed over their raw bytes,
    which start with the version byte, so they cannot collide with a label."""
    if isinstance(data, str):
        data = data.encode()
    return hmac.new(key, label.encode() + b"\n" + data, hashlib.sha256).hexdigest()


def verify_mac_hex(key: bytes, label: str, data: str | bytes, tag_hex: str | None) -> bool:
    if not isinstance(tag_hex, str) or len(tag_hex) != 64:
        return False
    try:
        given = bytes.fromhex(tag_hex)
    except ValueError:
        return False
    return hmac.compare_digest(bytes.fromhex(mac_hex(key, label, data)), given)
