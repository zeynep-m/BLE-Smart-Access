"""Build, parse and verify the 80-byte access credential."""

from __future__ import annotations

import hashlib
import hmac
import struct
from dataclasses import dataclass

from .constants import (
    CHALLENGE_LEN,
    CREDENTIAL_LEN,
    CREDENTIAL_VERSION,
    MAX_U32,
    NONCE_LEN,
    OFF_CHALLENGE,
    OFF_FLAGS,
    OFF_ISSUED_AT,
    OFF_NONCE,
    OFF_TAG,
    OFF_VERSION,
    SIGNED_LEN,
)


@dataclass(frozen=True)
class CredentialFields:
    user_ble_id: int      # users.ble_id
    door_ble_id: int      # doors.ble_id
    challenge: bytes      # 16 bytes from the door advertisement
    nonce: bytes          # 16 random bytes; its hex is the credentialId
    issued_at: int        # unix seconds
    ttl_seconds: int

    @property
    def credential_id(self) -> str:
        """32 lower-case hex characters (API `CredentialId`)."""
        return self.nonce.hex()


def _tag(signed: bytes, door_key: bytes) -> bytes:
    return hmac.new(door_key, signed, hashlib.sha256).digest()


def encode_credential(f: CredentialFields, door_key: bytes) -> bytes:
    if len(f.challenge) != CHALLENGE_LEN:
        raise ValueError("challenge must be 16 bytes")
    if len(f.nonce) != NONCE_LEN:
        raise ValueError("nonce must be 16 bytes")
    for name, v in (("user_ble_id", f.user_ble_id), ("door_ble_id", f.door_ble_id)):
        if not isinstance(v, int) or not 1 <= v <= MAX_U32:
            raise ValueError(f"{name} must be in 1..4294967295")
    if not 0 <= f.issued_at <= MAX_U32:
        raise ValueError("issued_at must fit in u32")
    if not 0 <= f.ttl_seconds <= 0xFFFF:
        raise ValueError("ttl_seconds must fit in u16")
    signed = (
        bytes([CREDENTIAL_VERSION, 0])
        + struct.pack(">II", f.user_ble_id, f.door_ble_id)
        + f.challenge
        + f.nonce
        + struct.pack(">IH", f.issued_at, f.ttl_seconds)
    )
    assert len(signed) == SIGNED_LEN
    return signed + _tag(signed, door_key)


def decode_credential(buf: bytes) -> CredentialFields | None:
    """Parse WITHOUT verifying. Fields of an unverified credential are
    attacker-controlled: never act on them before verify_tag() succeeds."""
    if not isinstance(buf, (bytes, bytearray)) or len(buf) != CREDENTIAL_LEN:
        return None
    if buf[OFF_VERSION] != CREDENTIAL_VERSION or buf[OFF_FLAGS] != 0:
        return None
    user, door = struct.unpack(">II", bytes(buf[2:10]))
    issued_at, ttl = struct.unpack(">IH", bytes(buf[OFF_ISSUED_AT:OFF_TAG]))
    return CredentialFields(
        user_ble_id=user,
        door_ble_id=door,
        challenge=bytes(buf[OFF_CHALLENGE:OFF_CHALLENGE + CHALLENGE_LEN]),
        nonce=bytes(buf[OFF_NONCE:OFF_NONCE + NONCE_LEN]),
        issued_at=issued_at,
        ttl_seconds=ttl,
    )


def verify_tag(buf: bytes, door_key: bytes) -> bool:
    """Constant-time check of the HMAC over bytes [0..48)."""
    if not isinstance(buf, (bytes, bytearray)) or len(buf) != CREDENTIAL_LEN:
        return False
    return hmac.compare_digest(_tag(bytes(buf[:SIGNED_LEN]), door_key), bytes(buf[OFF_TAG:]))


def challenge_digest(challenge: bytes) -> str:
    """SHA-256 of the challenge, hex. Stored as credential_issuances.challenge_digest."""
    return hashlib.sha256(challenge).hexdigest()
