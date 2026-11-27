"""Access Policy Engine (CE-T7, CE-T8).

Decides, at credential-issuance time, whether a user may open a door, and if so
issues a short-lived, door-bound, signed credential. The door never evaluates
policy; it only verifies what this engine signed.

Stateless: everything it needs arrives in the request context, which the
backend reads from PostgreSQL. "One outstanding credential per user" is
checked here against ``context.outstanding_credential`` and enforced again,
atomically, by the backend's partial unique index on credential_issuances.
"""

from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from typing import Callable

from ..protocol.constants import CHALLENGE_LEN, CREDENTIAL_TTL_S, NONCE_LEN
from ..protocol.credential import CredentialFields, challenge_digest, encode_credential
from ..protocol.keys import KEY_ID, credential_id_to_uuid, b64url_decode_exact, b64url_encode, canonical_uuid, check_ble_id, derive_door_key
from ..protocol.reasons import PolicyReason
from .models import CheckAccessRequest, CheckAccessResponse, GrantContext, IssuanceRecord, IssuedCredential
from .schedule import ScheduleError, is_within_schedule


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(dt: datetime) -> datetime:
    """Models only accept offset-aware times; this guards the engine's own clock."""
    if dt.tzinfo is None:
        raise ValueError("naive datetime reached the policy engine")
    return dt


def _uuid_or_none(value: object) -> str | None:
    try:
        return canonical_uuid(value)  # type: ignore[arg-type]
    except (ValueError, TypeError, AttributeError):
        return None


class PolicyEngine:
    def __init__(
        self,
        master_key: bytes,
        ttl_seconds: int = CREDENTIAL_TTL_S,
        now: Callable[[], datetime] = utc_now,
        random_bytes: Callable[[int], bytes] = os.urandom,
    ):
        self.master_key = master_key
        self.ttl_seconds = ttl_seconds
        self.now = now
        self.random_bytes = random_bytes

    def check_access(self, req: CheckAccessRequest) -> CheckAccessResponse:
        at = _aware(self.now())

        def deny(reason: PolicyReason, detail: str | None = None) -> CheckAccessResponse:
            return CheckAccessResponse(request_id=req.request_id, decision="DENIED", reason_code=reason.value,
                                       evaluated_at=at, detail=detail)

        user_id, door_id = _uuid_or_none(req.user_id), _uuid_or_none(req.door_id)
        try:
            challenge = b64url_decode_exact(req.device_challenge, CHALLENGE_LEN)
        except ValueError:
            challenge = None
        if user_id is None or door_id is None or challenge is None:
            return deny(PolicyReason.INVALID_REQUEST,
                        "user_id and door_id must be UUIDs, device_challenge 22 base64url characters")
        ctx = req.context
        if ctx.user is not None and _uuid_or_none(ctx.user.user_id) != user_id:
            return deny(PolicyReason.INVALID_REQUEST, "context.user does not match user_id")
        if ctx.door is not None and _uuid_or_none(ctx.door.door_id) != door_id:
            return deny(PolicyReason.INVALID_REQUEST, "context.door does not match door_id")

        user = ctx.user
        if user is None:
            return deny(PolicyReason.USER_UNKNOWN)
        if user.account_status != "active":
            return deny(PolicyReason.USER_INACTIVE, f"account_status={user.account_status}")
        if user.revoked:
            return deny(PolicyReason.USER_REVOKED)

        door = ctx.door
        if door is None:
            return deny(PolicyReason.DOOR_UNKNOWN)
        # The contract has no separate code for a disabled door: DOOR_UNKNOWN, with the cause in `detail`.
        if door.door_status != "active":
            return deny(PolicyReason.DOOR_UNKNOWN, f"door_status={door.door_status}")
        if door.device_id is None or _uuid_or_none(door.device_id) is None or door.device_status != "active":
            return deny(PolicyReason.DOOR_UNKNOWN, f"no active device (device_status={door.device_status})")

        live = [g for g in ctx.grants if self._grant_is_live(g, door_id, at)]
        if not live:
            return deny(PolicyReason.NO_PERMISSION, "no active grant valid at this moment for this door")
        matched, malformed, well_formed = None, [], False
        for g in live:
            try:
                inside = is_within_schedule(g.schedule_rule, at)
            except ScheduleError as e:
                malformed.append(f"{g.grant_id}: {e}")
                continue
            well_formed = True
            if inside:
                matched = g
                break
        if matched is None:
            if not well_formed:              # every live grant is malformed: ignored, fail closed
                return deny(PolicyReason.NO_PERMISSION, "malformed schedule: " + "; ".join(malformed))
            return deny(PolicyReason.OUTSIDE_SCHEDULE)

        out = ctx.outstanding_credential
        if out is not None and _aware(out.expires_at) > at:
            return deny(PolicyReason.OUTSTANDING_CREDENTIAL, f"credential {out.credential_id} valid until {out.expires_at.isoformat()}")

        try:
            user_ble, door_ble = check_ble_id(user.ble_id), check_ble_id(door.ble_id)
        except ValueError:
            return deny(PolicyReason.INVALID_REQUEST, "context ble_id missing or out of range")
        return self._issue(req, user_id, door_id, user_ble, door_ble, challenge, at, matched)

    @staticmethod
    def _grant_is_live(g: GrantContext, door_id: str, at: datetime) -> bool:
        if g.grant_status != "active":
            return False
        if _uuid_or_none(g.door_id) != door_id:
            return False
        if _aware(g.valid_from) > at:
            return False
        return g.valid_until is None or _aware(g.valid_until) > at

    def _issue(self, req: CheckAccessRequest, user_id: str, door_id: str, user_ble: int, door_ble: int,
               challenge: bytes, at: datetime, grant: GrantContext) -> CheckAccessResponse:
        nonce = self.random_bytes(NONCE_LEN)
        issued_at_s = int(at.timestamp())
        expires = at + timedelta(seconds=self.ttl_seconds)
        cred = encode_credential(
            CredentialFields(
                user_ble_id=user_ble, door_ble_id=door_ble, challenge=challenge,
                nonce=nonce, issued_at=issued_at_s, ttl_seconds=self.ttl_seconds,
            ),
            derive_door_key(self.master_key, door_ble),
        )
        credential_id = nonce.hex()
        door = req.context.door
        return CheckAccessResponse(
            request_id=req.request_id,
            decision="GRANTED",
            reason_code=PolicyReason.OK.value,
            evaluated_at=at,
            credential=IssuedCredential(credential_id=credential_id, door_id=door_id, issued_at=at,
                                        expires_at=expires, blob=b64url_encode(cred)),
            matched_grant_id=grant.grant_id,
            issuance=IssuanceRecord(
                credential_id=credential_id_to_uuid(credential_id), user_id=user_id, door_id=door_id,
                device_id=door.device_id if door else None,
                challenge_digest=challenge_digest(challenge),
                issued_at=at, expires_at=expires,
                policy_version=door.policy_version if door else 0,
                key_id=KEY_ID,
            ),
        )
