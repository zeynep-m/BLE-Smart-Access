"""Request and response bodies of the policy engine.

The CE security service is stateless and never connects to PostgreSQL. The
backend (the only database client) reads the rows below, sends them as the
request context, and stores the returned issuance record. Field names follow
services/backend/migrations/0001_initial_schema.sql.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal, Optional

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field


class _Model(BaseModel):
    model_config = ConfigDict(extra="ignore")


class UserContext(_Model):
    user_id: str
    ble_id: int                              # users.ble_id (u32, immutable, goes into the credential)
    account_status: str                      # users.account_status: 'active' | 'disabled'
    revoked: bool = False                    # emergency revocation flag, if the backend keeps one


class DoorContext(_Model):
    # Every field is required: a context with a missing field must fail, never default to "allowed".
    door_id: str
    ble_id: int                              # doors.ble_id
    door_status: str                         # doors.door_status
    device_id: Optional[str]                 # door_devices.device_id of the door's device (null = none)
    device_status: Optional[str]             # door_devices.device_status
    policy_version: int                      # door_devices.policy_version


class GrantContext(_Model):
    grant_id: str
    door_id: str                             # access_grants.door_id (NOT NULL in the schema)
    access_role: str = ""
    grant_status: str                        # 'active' | 'revoked' | 'expired'
    valid_from: AwareDatetime                # times must carry an offset; naive times are refused (422)
    valid_until: Optional[AwareDatetime]
    schedule_rule: Any                       # required; null is malformed (POLICY_INVALID)


class OutstandingCredential(_Model):
    credential_id: str
    expires_at: AwareDatetime


class AccessContext(_Model):
    # All four keys are required (null is allowed where noted); a missing key is a 422, not a default.
    user: Optional[UserContext]              # null = no such user
    door: Optional[DoorContext]              # null = no such door
    grants: list[GrantContext]               # this user's grants on this door (any status)
    outstanding_credential: Optional[OutstandingCredential]  # newest status='issued' row, or null


class CheckAccessRequest(_Model):
    request_id: Optional[str] = None
    user_id: str                             # from the backend's verified JWT, never from the app body
    door_id: str                             # from the door's BLE advertisement
    device_challenge: str                    # API `deviceChallenge`: 16 bytes, base64url, 22 characters
    context: AccessContext


class IssuedCredential(_Model):
    """API `AccessCredential`, ready to pass to the app."""
    credential_id: str                       # 32 hex characters (hex of the 16-byte nonce)
    door_id: str
    issued_at: datetime
    expires_at: datetime
    blob: str                                # base64url, no padding, of the 80-byte credential


class IssuanceRecord(_Model):
    """What the backend inserts into credential_issuances (status 'issued')."""
    credential_id: str                       # the same 16 bytes as a UUID
    user_id: str
    door_id: str
    device_id: Optional[str]
    challenge_digest: str                    # hex SHA-256 of the challenge
    issued_at: datetime
    expires_at: datetime
    policy_version: int
    key_id: str


class CheckAccessResponse(_Model):
    request_id: Optional[str] = None
    decision: Literal["GRANTED", "DENIED"]
    reason_code: str                         # API `ReasonCode`
    evaluated_at: datetime
    detail: Optional[str] = None             # for logs and admins, never shown to the user
    credential: Optional[IssuedCredential] = None
    matched_grant_id: Optional[str] = None
    issuance: Optional[IssuanceRecord] = None
