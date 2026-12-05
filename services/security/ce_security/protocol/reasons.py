"""Reason codes. Part of the frozen interface: add new codes at the end, never
renumber or reuse one.

The names are the `ReasonCode` enum of the shared API contract. Two situations
have no code of their own there, so the engine reports the nearest one and says
why in the free-text `detail`: a disabled door or one without an active device
is DOOR_UNKNOWN, and a grant with a malformed schedule is NO_PERMISSION (fail
closed). OFFLINE_NOT_ALLOWED (door code 9) is not in the contract's enum yet;
it is proposed in docs/architecture/ce-contract-proposals.md."""

from enum import Enum, IntEnum


class PolicyReason(str, Enum):
    """Returned by the policy engine when a credential is requested."""

    OK = "OK"
    INVALID_REQUEST = "INVALID_REQUEST"
    USER_UNKNOWN = "USER_UNKNOWN"
    USER_INACTIVE = "USER_INACTIVE"
    USER_REVOKED = "USER_REVOKED"
    DOOR_UNKNOWN = "DOOR_UNKNOWN"
    NO_PERMISSION = "NO_PERMISSION"
    OUTSIDE_SCHEDULE = "OUTSIDE_SCHEDULE"
    OUTSTANDING_CREDENTIAL = "OUTSTANDING_CREDENTIAL"


class DoorReason(IntEnum):
    """Returned by the door when a credential is presented over BLE.

    The numeric value travels over BLE and is what the C core returns.
    Checks run in DOOR_CHECK_ORDER, which is not numeric order for codes added
    later (OFFLINE_NOT_ALLOWED runs after REVOKED).
    """

    OK = 0
    BAD_FORMAT = 1
    TOO_FAR = 2
    WRONG_DOOR = 3
    STALE_CHALLENGE = 4
    BAD_SIGNATURE = 5
    REVOKED = 6
    REPLAYED = 7
    RATE_LIMITED = 8
    OFFLINE_NOT_ALLOWED = 9


DOOR_CHECK_ORDER = (
    DoorReason.BAD_FORMAT,
    DoorReason.TOO_FAR,
    DoorReason.WRONG_DOOR,
    DoorReason.STALE_CHALLENGE,
    DoorReason.BAD_SIGNATURE,
    DoorReason.REVOKED,
    DoorReason.OFFLINE_NOT_ALLOWED,
    DoorReason.REPLAYED,
    DoorReason.RATE_LIMITED,
)

POLICY_CHECK_ORDER = (
    PolicyReason.INVALID_REQUEST,
    PolicyReason.USER_UNKNOWN,
    PolicyReason.USER_INACTIVE,
    PolicyReason.USER_REVOKED,
    PolicyReason.DOOR_UNKNOWN,
    PolicyReason.NO_PERMISSION,
    PolicyReason.OUTSIDE_SCHEDULE,
    PolicyReason.OUTSTANDING_CREDENTIAL,
)
