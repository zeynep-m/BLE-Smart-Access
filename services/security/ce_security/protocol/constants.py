"""Shared protocol constants.

The C verification core (firmware/esp32-c3/components/ce_verify) mirrors these
values. Change both together and regenerate the test vectors with
``python tools/gen_test_vectors.py``.
"""

CREDENTIAL_VERSION = 0x01

# Binary credential layout (big-endian), 80 bytes in total, as fixed by the
# shared API contract (contracts/api/openapi.yaml, AccessCredential). User and
# door are identified by the immutable u32 `bleId` of the users / doors rows
# (services/backend/migrations/0003); the UUIDs never travel over BLE.
#
#   [0]        version       u8   (0x01)
#   [1]        flags         u8   (reserved, must be 0)
#   [2..6)     user bleId    u32  users.ble_id
#   [6..10)    door bleId    u32  doors.ble_id
#   [10..26)   challenge     16 bytes, copied from the door's BLE advertisement
#   [26..42)   nonce         16 bytes, random; hex of it is the API credentialId
#   [42..46)   issued_at     u32 unix seconds (informational: the door has no clock)
#   [46..48)   ttl_seconds   u16 (informational)
#   [48..80)   tag           HMAC-SHA256(door_key, bytes[0..48))
OFF_VERSION = 0
OFF_FLAGS = 1
OFF_USER = 2
OFF_DOOR = 6
OFF_CHALLENGE = 10
OFF_NONCE = 26
OFF_ISSUED_AT = 42
OFF_TTL = 46
OFF_TAG = 48

CHALLENGE_LEN = 16
NONCE_LEN = 16
TAG_LEN = 32
SIGNED_LEN = 48
CREDENTIAL_LEN = 80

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
