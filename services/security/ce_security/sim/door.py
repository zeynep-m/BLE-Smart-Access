"""Software stand-in for the EEE team's ESP32-C3 access device (CE-T9).

Runs the same door-side logic as the C core in
firmware/esp32-c3/components/ce_verify (both are checked against the same test
vectors), so the whole access path can be tested before hardware exists.
Simulated here: BLE (advertisement() and present() are method calls), RSSI
(passed in by the caller instead of measured), flash (files in storage_dir),
the relay (an unlocked_until timestamp) and Wi-Fi (the ``online`` flag).
"""

from __future__ import annotations

import json
import math
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Optional, Protocol

from ..protocol.constants import (
    CHALLENGE_PERIOD_MS,
    CHALLENGE_RING_SIZE,
    DEFAULT_MAX_SYNC_AGE_MS,
    DEFAULT_RSSI_THRESHOLD_DBM,
    MAX_SEEN_PER_CHALLENGE,
)
from ..protocol.credential import decode_credential, verify_tag
from ..protocol.keys import b64url_encode, check_ble_id
from ..protocol.reasons import DoorReason
from ..sync.log_batch import sign_log_batch, verify_log_ack
from ..sync.revocation import parse_revocation_message, sign_revocation_request
from .challenge_ring import ChallengeRing
from .file_store import atomic_write_json, ensure_dir, read_json
from .log_queue import LogQueue


class Clock(Protocol):
    def mono(self) -> int: ...


class SyncTransport(Protocol):
    # fetch: the door sends a fresh nonce; the signed list must echo it.
    def fetch_revocations(self, door_ble_id: int, nonce: str, request_tag: str) -> tuple[str, str]: ...
    def push_logs(self, door_ble_id: int, body: str, tag: str) -> tuple[dict, str]: ...
    # -> ({accepted, duplicates, ackUpTo}, X-CE-Tag of the ack)


@dataclass
class PresentResult:
    ok: bool
    reason: DoorReason
    user_ble_id: Optional[int] = None
    credential_id: Optional[str] = None       # 32 hex characters
    offline: bool = False

    @property
    def code(self) -> int:
        return int(self.reason)


class DoorSimulator:
    def __init__(
        self,
        door_ble_id: int,
        door_key: bytes,
        storage_dir: Path | str,
        clock: Clock,
        rssi_threshold_dbm: int = DEFAULT_RSSI_THRESHOLD_DBM,
        offline_mode: str = "enabled",               # "enabled" | "disabled"   (API Door.offlineMode)
        max_sync_age_ms: int = DEFAULT_MAX_SYNC_AGE_MS,
        challenge_period_ms: int = CHALLENGE_PERIOD_MS,
        ring_size: int = CHALLENGE_RING_SIZE,
        unlock_ms: int = 5_000,
        batch_size: int = 50,
        random_bytes: Callable[[int], bytes] = os.urandom,
    ):
        if offline_mode not in ("enabled", "disabled"):
            raise ValueError("offline_mode must be 'enabled' or 'disabled'")
        self.door_ble_id = check_ble_id(door_ble_id)
        self.door_key = door_key
        self.storage_dir = Path(storage_dir)
        self.clock = clock
        self.rssi_threshold_dbm = rssi_threshold_dbm
        self.offline_mode = offline_mode
        self.max_sync_age_ms = max_sync_age_ms
        self.unlock_ms = unlock_ms
        self.batch_size = batch_size
        self.online = True
        self.unlocked_until = -1
        self._boot(challenge_period_ms, ring_size, random_bytes)

    # ---- boot ----------------------------------------------------------------
    def _boot(self, period_ms: int, ring_size: int, random_bytes) -> None:
        ensure_dir(self.storage_dir)
        self.boot_start_mono = self.clock.mono()
        state_path = self.storage_dir / "door-state.json"
        self.boot_id = int(read_json(state_path, {"boot_id": 0}).get("boot_id", 0)) + 1
        atomic_write_json(state_path, {"boot_id": self.boot_id})

        # The revocation list MUST survive a power cut, or a reboot would
        # silently un-revoke everyone until the next successful sync.
        self.revocation_path = self.storage_dir / "revocations.json"
        rl = read_json(self.revocation_path, None)
        # A list that exists but cannot be read must not silently un-revoke
        # everyone: the door then refuses every credential until a sync succeeds.
        self.revocation_state_lost = rl is None and self.revocation_path.exists()
        if not isinstance(rl, dict) or not isinstance(rl.get("version"), int) or not isinstance(rl.get("userIds"), list):
            self.revocation_state_lost = self.revocation_state_lost or self.revocation_path.exists()
            rl = {"version": 0, "userIds": []}
        self.revocation_version = rl["version"]
        self.revoked = set(rl["userIds"])
        cfg = rl.get("config") if isinstance(rl.get("config"), dict) else {}
        self._apply_config(cfg)
        self.random_bytes = random_bytes
        # Not persisted on purpose: after a reboot the door does not know how
        # stale its list is, so it counts as offline until the next sync.
        self.last_sync_uptime: Optional[int] = None
        self._pending_nonce: Optional[str] = None

        self.queue = LogQueue(self.storage_dir)
        self.ring = ChallengeRing(period_ms, ring_size, self.uptime_ms, random_bytes)

    def _apply_config(self, cfg: dict) -> None:
        """Settings the backend sends with the signed list (already validated)."""
        if "offlineMode" in cfg:
            self.offline_mode = cfg["offlineMode"]
        if "rssiThreshold" in cfg:
            self.rssi_threshold_dbm = cfg["rssiThreshold"]

    def uptime_ms(self) -> int:
        return self.clock.mono() - self.boot_start_mono

    # ---- BLE -------------------------------------------------------------------
    def advertisement(self) -> dict:
        """What the door broadcasts: its bleId and the current challenge (16 bytes, base64url:
        exactly what the app sends as `deviceChallenge`)."""
        return {"door_ble_id": self.door_ble_id, "challenge": b64url_encode(self.ring.current())}

    def is_unlocked(self) -> bool:
        return self.uptime_ms() < self.unlocked_until

    def sync_age_ms(self) -> Optional[int]:
        return None if self.last_sync_uptime is None else self.uptime_ms() - self.last_sync_uptime

    def is_offline(self) -> bool:
        age = self.sync_age_ms()
        return age is None or age > self.max_sync_age_ms

    def present(self, credential: bytes, rssi_dbm: float) -> PresentResult:
        """A phone writes a credential over BLE; the door measured rssi_dbm itself."""
        r = self._verify(credential, rssi_dbm)
        if r.ok:
            self.unlocked_until = self.uptime_ms() + self.unlock_ms
        self.queue.append({
            "bootId": self.boot_id,
            "uptimeMs": self.uptime_ms(),
            "event": "GRANTED" if r.ok else "DENIED",
            "reason": r.reason.name,
            "userId": r.user_ble_id,           # only set once the signature checked out
            "credentialId": r.credential_id,
            "rssi": rssi_dbm if isinstance(rssi_dbm, (int, float)) and math.isfinite(rssi_dbm) else None,
            "offline": r.offline,
        })
        return r

    def _verify(self, credential: bytes, rssi_dbm: float) -> PresentResult:
        offline = self.is_offline()
        f = decode_credential(credential)
        if f is None:
            return PresentResult(False, DoorReason.BAD_FORMAT, offline=offline)
        if not isinstance(rssi_dbm, (int, float)) or not math.isfinite(rssi_dbm) or rssi_dbm < self.rssi_threshold_dbm:
            return PresentResult(False, DoorReason.TOO_FAR, offline=offline)
        if f.door_ble_id != self.door_ble_id:
            return PresentResult(False, DoorReason.WRONG_DOOR, offline=offline)
        entry = self.ring.find(f.challenge)
        if entry is None:
            return PresentResult(False, DoorReason.STALE_CHALLENGE, offline=offline)
        if not verify_tag(credential, self.door_key):
            return PresentResult(False, DoorReason.BAD_SIGNATURE, offline=offline)

        # From here on the fields are authentic.
        ids = {"user_ble_id": f.user_ble_id, "credential_id": f.credential_id, "offline": offline}
        if f.user_ble_id in self.revoked:
            return PresentResult(False, DoorReason.REVOKED, **ids)
        if offline and (self.offline_mode == "disabled" or self.revocation_state_lost):
            return PresentResult(False, DoorReason.OFFLINE_NOT_ALLOWED, **ids)
        if f.nonce in entry.seen:
            return PresentResult(False, DoorReason.REPLAYED, **ids)
        if len(entry.seen) >= MAX_SEEN_PER_CHALLENGE:
            return PresentResult(False, DoorReason.RATE_LIMITED, **ids)
        entry.seen.add(f.nonce)
        return PresentResult(True, DoorReason.OK, **ids)

    # ---- background sync ---------------------------------------------------
    def new_sync_nonce(self) -> str:
        self._pending_nonce = self.random_bytes(16).hex()
        return self._pending_nonce

    def apply_revocation_list(self, body: str, tag: str):
        res = parse_revocation_message(body, tag, self.door_key, self.door_ble_id, self.revocation_version,
                                       expected_nonce=self._pending_nonce)
        self._pending_nonce = None                     # one response per request
        if not res.ok:
            return res
        cfg = {"offlineMode": self.offline_mode, "rssiThreshold": self.rssi_threshold_dbm, **res.config}
        atomic_write_json(self.revocation_path, {"version": res.version, "userIds": list(res.user_ids),
                                                 "config": cfg})
        self.revocation_version = res.version
        self.revoked = set(res.user_ids)
        self._apply_config(res.config)
        self.revocation_state_lost = False
        self.last_sync_uptime = self.uptime_ms()
        return res

    def sync(self, transport: SyncTransport) -> dict:
        """One background sync: pull the revocation list, then push queued
        records in batches. Never on the access path: present() does not wait
        for it. A failure leaves the queue untouched for the next attempt."""
        if not self.online:
            return {"ok": False, "reason": "OFFLINE"}
        result = {"ok": True, "revocation": None, "uploaded": 0, "duplicates": 0}
        try:
            nonce = self.new_sync_nonce()
            body, tag = transport.fetch_revocations(self.door_ble_id, nonce,
                                                    sign_revocation_request(self.door_ble_id, nonce, self.door_key))
            rev = self.apply_revocation_list(body, tag)
            result["revocation"] = rev
            if not rev.ok:
                return {**result, "ok": False, "reason": f"REVOCATION_{rev.reason}"}
            while len(self.queue) > 0:
                if not self.online:
                    return {**result, "ok": False, "reason": "OFFLINE"}
                batch = self.queue.peek(self.batch_size)
                raw = json.dumps({
                    "type": "log-batch", "doorId": self.door_ble_id, "bootId": self.boot_id,
                    "uptimeMs": self.uptime_ms(), "records": batch,
                }, separators=(",", ":"))
                ack, ack_tag = transport.push_logs(self.door_ble_id, raw, sign_log_batch(raw, self.door_key))
                up_to = ack.get("ackUpTo") if isinstance(ack, dict) else None
                # OQ-13: delete records only for a signed ack of this very batch, never beyond what it held.
                if (not verify_log_ack(self.door_ble_id, raw, up_to, ack_tag, self.door_key)
                        or up_to > max(r["seq"] for r in batch)):
                    return {**result, "ok": False, "reason": "BAD_ACK"}
                self.queue.ack(int(up_to))
                result["uploaded"] += int(ack.get("accepted", 0))
                result["duplicates"] += int(ack.get("duplicates", 0))
            return result
        except Exception as e:  # network or server error: retry next time
            return {**result, "ok": False, "reason": "NETWORK_ERROR", "error": str(e)}
