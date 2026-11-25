"""Reason codes. Part of the frozen interface: add new codes at the end, never
renumber or reuse one."""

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
    # added for the shared PostgreSQL schema
    DOOR_DISABLED = "DOOR_DISABLED"
    POLICY_INVALID = "POLICY_INVALID"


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
    PolicyReason.DOOR_DISABLED,
    PolicyReason.NO_PERMISSION,
    PolicyReason.POLICY_INVALID,
    PolicyReason.OUTSIDE_SCHEDULE,
    PolicyReason.OUTSTANDING_CREDENTIAL,
)
