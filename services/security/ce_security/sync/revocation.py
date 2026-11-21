"""Door revocation lists (CE-T8).

Backend side: the CE service signs the list the backend assembled, with the
door's own key, so the door can verify bytes before it parses anything.
Door side: verify, reject lists for another door, older versions (rollback) and
responses to a different request (the door sends a fresh random nonce with each
fetch and the list is signed together with it, so a captured old list cannot be
replayed to make an offline door look synced), then persist.

The version is door_devices.policy_version: the backend bumps it whenever a
change could affect that door (account disabled, grant revoked, emergency
revocation). A door never accepts a version lower than the one it holds.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass

from ..protocol.constants import MAX_REVOKED
from ..protocol.keys import MacLabel, canonical_uuid, mac_hex, verify_mac_hex


@dataclass(frozen=True)
class SignedMessage:
    body: str   # exact bytes on the wire (UTF-8 JSON)
    tag: str    # hex HMAC, sent in the X-CE-Tag header


_NONCE = re.compile(r"^[0-9a-f]{32}$")


def build_revocation_message(door_id: str, version: int, user_ids: list[str], door_key: bytes,
                             nonce: str) -> SignedMessage:
    if not isinstance(version, int) or version < 0:
        raise ValueError("version must be a non-negative integer")
    if not isinstance(nonce, str) or not _NONCE.match(nonce):
        raise ValueError("nonce must be 32 lower-case hex characters (sent by the door)")
    ids = sorted({canonical_uuid(u) for u in user_ids})
    if len(ids) > MAX_REVOKED:
        raise ValueError(f"at most {MAX_REVOKED} revoked users per door")
    body = json.dumps(
        {"type": "revocation-list", "door_id": canonical_uuid(door_id), "version": version,
         "nonce": nonce, "user_ids": ids},
        separators=(",", ":"),
    )
    return SignedMessage(body=body, tag=mac_hex(door_key, MacLabel.REVOCATION_LIST, body))


@dataclass(frozen=True)
class ParsedRevocations:
    ok: bool
    reason: str | None = None
    version: int = 0
    user_ids: tuple[str, ...] = ()


def parse_revocation_message(body: str, tag: str, door_key: bytes, door_id: str, current_version: int,
                             expected_nonce: str) -> ParsedRevocations:
    if not verify_mac_hex(door_key, MacLabel.REVOCATION_LIST, body, tag):
        return ParsedRevocations(False, "BAD_TAG")
    try:
        msg = json.loads(body)
    except ValueError:
        return ParsedRevocations(False, "BAD_BODY")
    if (not isinstance(msg, dict) or msg.get("type") != "revocation-list"
            or not isinstance(msg.get("version"), int) or not isinstance(msg.get("user_ids"), list)):
        return ParsedRevocations(False, "BAD_BODY")
    if msg.get("door_id") != canonical_uuid(door_id):
        return ParsedRevocations(False, "WRONG_DOOR")
    if msg.get("nonce") != expected_nonce:
        return ParsedRevocations(False, "STALE_RESPONSE")
    if msg["version"] < current_version:
        return ParsedRevocations(False, "ROLLBACK")
    ids = msg["user_ids"]
    if len(ids) > MAX_REVOKED:
        return ParsedRevocations(False, "TOO_MANY")
    try:
        if any(canonical_uuid(u) != u for u in ids):
            return ParsedRevocations(False, "BAD_BODY")
    except (ValueError, TypeError, AttributeError):
        return ParsedRevocations(False, "BAD_BODY")
    return ParsedRevocations(True, None, msg["version"], tuple(ids))
