"""Door revocation lists and door settings (CE-T8).

Backend side: the CE service signs the list the backend assembled, with the
door's own key, so the door can verify bytes before it parses anything.
Door side: verify, reject lists for another door, older versions (rollback) and
responses to a different request (the door sends a fresh random nonce with each
fetch and the list is signed together with it, so a captured old list cannot be
replayed to make an offline door look synced), then persist.

Wire format = `RevocationListMessage` of the shared API contract, plus two
optional fields proposed in docs/architecture/ce-contract-proposals.md:

    {"type":"revocation-list","doorId":101,"version":3,"userIds":[5,17],
     "nonce":"<32 hex>","config":{"offlineMode":"enabled","rssiThreshold":-70}}

`userIds` are users' u32 `bleId`, ascending. `config` is how the per-door
settings of the API (`offlineMode`, `rssiThreshold`) reach the door; both parts
are covered by the same X-CE-Tag.

The version is door_devices.policy_version: the backend bumps it whenever a
change could affect that door (account disabled, grant revoked, emergency
revocation, door settings). A door never accepts a version lower than the one
it holds.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field

from ..protocol.constants import MAX_REVOKED
from ..protocol.keys import MacLabel, check_ble_id, mac_hex, verify_mac_hex

OFFLINE_MODES = ("enabled", "disabled")


@dataclass(frozen=True)
class SignedMessage:
    body: str   # exact bytes on the wire (UTF-8 JSON)
    tag: str    # hex HMAC, sent in the X-CE-Tag header


_NONCE = re.compile(r"^[0-9a-f]{32}$")


def _check_config(config: dict) -> dict:
    if not isinstance(config, dict) or set(config) - {"offlineMode", "rssiThreshold"}:
        raise ValueError("config may only contain offlineMode and rssiThreshold")
    out: dict = {}
    if "offlineMode" in config:
        if config["offlineMode"] not in OFFLINE_MODES:
            raise ValueError("offlineMode must be 'enabled' or 'disabled'")
        out["offlineMode"] = config["offlineMode"]
    if "rssiThreshold" in config:
        v = config["rssiThreshold"]
        if isinstance(v, bool) or not isinstance(v, int) or not -100 <= v <= 0:
            raise ValueError("rssiThreshold must be an integer in -100..0")
        out["rssiThreshold"] = v
    return out


def revocation_request_data(door_ble_id: int, nonce: str) -> str:
    """What the door MACs when it asks for its list: "<door bleId, decimal>\n<nonce>"."""
    check_ble_id(door_ble_id)
    if not isinstance(nonce, str) or not _NONCE.match(nonce):
        raise ValueError("nonce must be 32 lower-case hex characters (sent by the door)")
    return f"{door_ble_id}\n{nonce}"


def sign_revocation_request(door_ble_id: int, nonce: str, door_key: bytes) -> str:
    """Door side: X-CE-Tag of `GET /doors/{bleDoorId}/revocations?nonce=...` (OQ-8).
    Without it anyone could read who is revoked on a door, or make the
    backend and CE sign lists on demand."""
    return mac_hex(door_key, MacLabel.REVOCATION_REQUEST, revocation_request_data(door_ble_id, nonce))


def verify_revocation_request(door_ble_id: int, nonce: str, tag: str | None, door_key: bytes) -> bool:
    try:
        data = revocation_request_data(door_ble_id, nonce)
    except ValueError:
        return False
    return verify_mac_hex(door_key, MacLabel.REVOCATION_REQUEST, data, tag)


def build_revocation_message(door_ble_id: int, version: int, user_ble_ids: list[int], door_key: bytes,
                             nonce: str, config: dict | None = None) -> SignedMessage:
    check_ble_id(door_ble_id)
    if isinstance(version, bool) or not isinstance(version, int) or version < 0:
        raise ValueError("version must be a non-negative integer")
    if not isinstance(nonce, str) or not _NONCE.match(nonce):
        raise ValueError("nonce must be 32 lower-case hex characters (sent by the door)")
    ids = sorted({check_ble_id(u) for u in user_ble_ids})
    if len(ids) > MAX_REVOKED:
        raise ValueError(f"at most {MAX_REVOKED} revoked users per door")
    msg: dict = {"type": "revocation-list", "doorId": door_ble_id, "version": version, "userIds": ids,
                 "nonce": nonce}
    if config:
        msg["config"] = _check_config(config)
    body = json.dumps(msg, separators=(",", ":"))
    return SignedMessage(body=body, tag=mac_hex(door_key, MacLabel.REVOCATION_LIST, body))


@dataclass(frozen=True)
class ParsedRevocations:
    ok: bool
    reason: str | None = None
    version: int = 0
    user_ids: tuple[int, ...] = ()
    config: dict = field(default_factory=dict)


def parse_revocation_message(body: str, tag: str, door_key: bytes, door_ble_id: int, current_version: int,
                             expected_nonce: str | None) -> ParsedRevocations:
    if not verify_mac_hex(door_key, MacLabel.REVOCATION_LIST, body, tag):
        return ParsedRevocations(False, "BAD_TAG")
    try:
        msg = json.loads(body)
    except ValueError:
        return ParsedRevocations(False, "BAD_BODY")
    if (not isinstance(msg, dict) or msg.get("type") != "revocation-list"
            or not isinstance(msg.get("version"), int) or isinstance(msg.get("version"), bool)
            or not isinstance(msg.get("userIds"), list)):
        return ParsedRevocations(False, "BAD_BODY")
    if msg.get("doorId") != door_ble_id:
        return ParsedRevocations(False, "WRONG_DOOR")
    if expected_nonce is None or msg.get("nonce") != expected_nonce:
        return ParsedRevocations(False, "STALE_RESPONSE")
    if msg["version"] < current_version:
        return ParsedRevocations(False, "ROLLBACK")
    ids = msg["userIds"]
    if len(ids) > MAX_REVOKED:
        return ParsedRevocations(False, "TOO_MANY")
    try:
        user_ids = tuple(check_ble_id(u) for u in ids)
        config = _check_config(msg["config"]) if "config" in msg else {}
    except ValueError:
        return ParsedRevocations(False, "BAD_BODY")
    return ParsedRevocations(True, None, msg["version"], user_ids, config)
