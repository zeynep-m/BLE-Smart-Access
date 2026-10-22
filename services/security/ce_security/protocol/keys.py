"""Key derivation and labelled MACs.

The CE security service holds one master key. Each door stores only its own
derived key, provisioned once at installation, so a compromised door exposes
its own key and nothing else. The database never stores key material: only
``KEY_ID`` (door_devices.key_id / credential_issuances.key_id).
"""

from __future__ import annotations

import hashlib
import hmac
import uuid

KEY_ID = "ce-door-key/v2"


class MacLabel:
    REVOCATION_LIST = "ce-revlist/v2"
    LOG_BATCH = "ce-logbatch/v2"


def canonical_uuid(value: str | uuid.UUID) -> str:
    """Lower-case hyphenated form. Raises ValueError for anything else."""
    return str(value if isinstance(value, uuid.UUID) else uuid.UUID(str(value)))


def derive_door_key(master_key: bytes, door_id: str | uuid.UUID) -> bytes:
    """32-byte key for one door: HMAC-SHA256(master, "ce-door-key/v2/<door uuid>")."""
    if not isinstance(master_key, (bytes, bytearray)) or len(master_key) < 32:
        raise TypeError("master_key must be at least 32 bytes")
    msg = f"{KEY_ID}/{canonical_uuid(door_id)}".encode()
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
