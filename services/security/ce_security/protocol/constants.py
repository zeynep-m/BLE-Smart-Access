"""Shared protocol constants.

The C verification core (firmware/esp32-c3/components/ce_verify) mirrors these
values. Change both together and regenerate the test vectors with
``python tools/gen_test_vectors.py``.
"""

CREDENTIAL_VERSION = 0x02

# Binary credential layout (big-endian), 104 bytes in total. Identifiers are the
# 16 raw bytes of the UUIDs used in the PostgreSQL schema.
#
#   [0]        version       u8   (0x02)
#   [1]        flags         u8   (reserved, must be 0)
#   [2..18)    user_id       16 bytes, users.user_id
#   [18..34)   door_id       16 bytes, doors.door_id
#   [34..50)   challenge     16 bytes, copied from the door's BLE advertisement
#   [50..66)   nonce         16 bytes, random; doubles as credential_issuances.credential_id
#   [66..70)   issued_at     u32 unix seconds (informational: the door has no clock)
#   [70..72)   ttl_seconds   u16 (informational)
#   [72..104)  tag           HMAC-SHA256(door_key, bytes[0..72))
OFF_VERSION = 0
OFF_FLAGS = 1
OFF_USER_ID = 2
OFF_DOOR_ID = 18
OFF_CHALLENGE = 34
OFF_NONCE = 50
OFF_ISSUED_AT = 66
OFF_TTL = 70
OFF_TAG = 72

ID_LEN = 16
CHALLENGE_LEN = 16
NONCE_LEN = 16
TAG_LEN = 32
SIGNED_LEN = 72
CREDENTIAL_LEN = 104

# Door-side freshness. The door generates a new random challenge every period
# from its own timer (it has no real-time clock). A challenge stays acceptable
# for RING_SIZE periods, so a credential is accepted for at most
# RING_SIZE x CHALLENGE_PERIOD_MS after it was requested: 3 x 20 s = 60 s.
CHALLENGE_PERIOD_MS = 20_000
CHALLENGE_RING_SIZE = 3
CREDENTIAL_TTL_S = 60

# Single-use bookkeeping per challenge. When full the door fails closed.
MAX_SEEN_PER_CHALLENGE = 32

# Maximum number of users on one door's revocation list.
MAX_REVOKED = 256

# Placeholder until bench calibration (CE-T12). Not a measured value.
DEFAULT_RSSI_THRESHOLD_DBM = -70

# Hybrid offline policy (see contracts/offline-sync). A door whose last
# successful sync is older than this is "offline": in "allow" mode it still
# verifies credentials but marks every event for mandatory review; in "deny"
# mode it refuses with OFFLINE_NOT_ALLOWED.
DEFAULT_MAX_SYNC_AGE_MS = 10 * 60 * 1000

MAX_U32 = 0xFFFFFFFF
