/*
 * ce_verify -- door-side credential verification for the ESP32-C3.
 *
 * Portable C11, no heap, no clock. Mirrors DoorSimulator._verify() in
 * services/security/ce_security/sim/door.py; both are checked against the same
 * test vectors (firmware/esp32-c3/host_test). Change the protocol in one place,
 * regenerate the vectors with `python services/security/tools/gen_test_vectors.py`,
 * and the other side's test fails until it matches.
 *
 * Owner: Computer Engineering. Integration into the firmware: EEE.
 * Credential format: contracts/credentials/README.md (version 1, 80 bytes, as in the API contract).
 */
#ifndef CE_VERIFY_H
#define CE_VERIFY_H

#include <stddef.h>
#include <stdint.h>

#define CE_CRED_VERSION            0x01
#define CE_CRED_LEN                80
#define CE_SIGNED_LEN              48
#define CE_CHALLENGE_LEN           16
#define CE_NONCE_LEN               16
#define CE_KEY_LEN                 32
#define CE_RING_SIZE               3     /* x 20 s period = 60 s max lifetime */
#define CE_MAX_SEEN_PER_CHALLENGE  32
#define CE_MAX_REVOKED             256
#define CE_SYNC_NEVER              UINT32_MAX

/* Field offsets inside the credential. */
#define CE_OFF_USER       2     /* u32, big-endian: users.ble_id */
#define CE_OFF_DOOR       6     /* u32, big-endian: doors.ble_id */
#define CE_OFF_CHALLENGE  10
#define CE_OFF_NONCE      26

/* Numeric values travel over BLE; keep identical to ce_security/protocol/reasons.py.
 * Checks run in this order: 1,2,3,4,5,6,9,7,8. */
typedef enum {
    CE_OK                  = 0,
    CE_BAD_FORMAT          = 1,
    CE_TOO_FAR             = 2,
    CE_WRONG_DOOR          = 3,
    CE_STALE_CHALLENGE     = 4,
    CE_BAD_SIGNATURE       = 5,
    CE_REVOKED             = 6,
    CE_REPLAYED            = 7,
    CE_RATE_LIMITED        = 8,
    CE_OFFLINE_NOT_ALLOWED = 9
} ce_reason_t;

typedef struct {
    uint8_t in_use;
    uint8_t challenge[CE_CHALLENGE_LEN];
    uint8_t seen_count;
    uint8_t seen[CE_MAX_SEEN_PER_CHALLENGE][CE_NONCE_LEN];
} ce_slot_t;

typedef struct {
    uint32_t  door_ble_id;
    uint8_t   key[CE_KEY_LEN];
    int       rssi_threshold_dbm;
    uint8_t   offline_deny;                 /* per-door hybrid policy: 1 = refuse when offline */
    uint32_t  max_sync_age_ms;              /* older last sync = offline */
    ce_slot_t ring[CE_RING_SIZE];
    uint8_t   ring_next;                    /* slot the next rotation overwrites */
    uint32_t  revoked_version;
    uint16_t  revoked_count;
    uint32_t  revoked[CE_MAX_REVOKED];      /* users.ble_id, kept sorted for binary search */
} ce_door_t;

/* Filled in once the signature has verified. `offline` is set on every call. */
typedef struct {
    uint32_t user_ble_id;
    uint8_t nonce[CE_NONCE_LEN];            /* hex of it = API credentialId */
    uint8_t authentic;                      /* 1 if user_ble_id/nonce are valid */
    uint8_t offline;                        /* 1 = event must be flagged for review */
} ce_ids_t;

void ce_door_init(ce_door_t *d, uint32_t door_ble_id, const uint8_t key[CE_KEY_LEN],
                  int rssi_threshold_dbm, uint8_t offline_deny, uint32_t max_sync_age_ms);

/* Door settings that arrive with the signed list (`config` in the list message:
 * rssiThreshold, offlineMode "disabled" = offline_deny 1). Same threading rule as ce_set_revoked(). */
void ce_set_config(ce_door_t *d, int rssi_threshold_dbm, uint8_t offline_deny);

/* Call at boot and advance the ring for elapsed periods before challenge access
 * or verification, using fresh bytes from the hardware RNG (esp_fill_random).
 * Overwrites the oldest challenge and forgets the nonces seen against it.
 * Nothing here needs to survive a reboot. */
void ce_rotate_challenge(ce_door_t *d, const uint8_t fresh[CE_CHALLENGE_LEN]);

/* The challenge the door exposes through the challenge characteristic (Read,
 * BLE contract SW-T5), or NULL before the first rotation. It is not put in the
 * advertisement: 16 bytes plus the 128-bit service UUID do not fit in 31 bytes. */
const uint8_t *ce_current_challenge(const ce_door_t *d);

/* Replace the local revocation set (count users' bleIds, any order).
 * Low level: prefer ce_revlist_apply(), which verifies the signed list first.
 * The caller must already have verified the list's MAC, its door id, the nonce it
 * sent with the fetch, and rejected versions older than d->revoked_version
 * (contracts/offline-sync). Returns 0, or -1 if count > CE_MAX_REVOKED.
 *
 * Not thread-safe: the list is rebuilt in place. Call ce_set_revoked() and
 * ce_verify() from the same FreeRTOS task, or hold one mutex around both. */
int ce_set_revoked(ce_door_t *d, uint32_t version, const uint32_t *ids, size_t count);

/* Run every door-side check, in protocol order. sync_age_ms is the time since
 * the last successful revocation-list sync (CE_SYNC_NEVER if none since boot).
 * On CE_OK the nonce is recorded, so the same bytes are refused next time.
 * `out` may be NULL. */
ce_reason_t ce_verify(ce_door_t *d, const uint8_t *cred, size_t len, int rssi_dbm,
                      uint32_t sync_age_ms, ce_ids_t *out);

/* X-CE-Tag for the door's revocation-list fetch (OQ-8), so only the real door
 * gets its list: hex(HMAC-SHA256(key, "ce-revreq/v1\n<door bleId, decimal>\n<nonce_hex>")).
 * nonce_hex is the 32 lower-case hex characters sent as ?nonce=. Writes 64 hex
 * characters plus NUL into out_hex. Returns 0, or -1 on a bad nonce or HMAC error. */
int ce_revreq_tag(const ce_door_t *d, const char *nonce_hex, char out_hex[65]);

/* OQ-13: is this log-upload ack really from the backend (CE-signed) for the batch
 * that was just sent? tag_hex is the X-CE-Tag of the backend's answer:
 * hex(HMAC-SHA256(key, "ce-logack/v1\n<door bleId>\n<ackUpTo>\n<hex SHA-256 of body>")).
 * Returns 1 only if it verifies. The caller must also ignore an ackUpTo larger than
 * the highest seq in that batch, and delete records from flash only after a 1. */
int ce_logack_verify(const ce_door_t *d, const uint8_t *body, size_t body_len, uint32_t ack_up_to,
                     const char *tag_hex);

/* Result of ce_revlist_apply(); same names and order as parse_revocation_message()
 * in services/security/ce_security/sync/revocation.py. */
typedef enum {
    CE_REVLIST_OK             = 0,
    CE_REVLIST_BAD_TAG        = 1,   /* X-CE-Tag is not ce-revlist/v1 of this body under the door key */
    CE_REVLIST_BAD_BODY       = 2,   /* not the list message, or invalid ids / config */
    CE_REVLIST_WRONG_DOOR     = 3,   /* signed for another door */
    CE_REVLIST_STALE_RESPONSE = 4,   /* not the answer to the fetch the door just made (nonce) */
    CE_REVLIST_ROLLBACK       = 5,   /* older than the list the door holds */
    CE_REVLIST_TOO_MANY       = 6    /* more than CE_MAX_REVOKED users */
} ce_revlist_result_t;

/* Verify the signed revocation list from GET /doors/<bleId>/revocations and, only if
 * every check passes, replace the revocation set and apply its `config`
 * (offlineMode, rssiThreshold). body/body_len: the response body exactly as received;
 * tag_hex: its X-CE-Tag (64 lower-case hex, NUL-terminated); expected_nonce_hex: the
 * nonce the door sent with this fetch (NULL if none is pending). The nonce is single
 * use: forget it after this call whatever the result. Nothing changes unless the result
 * is CE_REVLIST_OK; then the caller should also persist the list and restart its
 * sync-age timer. No heap; the body is parsed in place (the compact JSON the CE
 * service produces; whitespace is allowed, escaped strings are not).
 * Same threading rule as ce_set_revoked(). */
ce_revlist_result_t ce_revlist_apply(ce_door_t *d, const char *body, size_t body_len,
                                     const char *tag_hex, const char *expected_nonce_hex);

/* X-CE-Tag for a log upload (POST /doors/<bleId>/logs):
 * hex(HMAC-SHA256(key, "ce-logbatch/v1\n" + body)), body exactly as sent.
 * Writes 64 hex characters plus NUL. Returns 0, or -1 on an HMAC error. */
int ce_logbatch_tag(const ce_door_t *d, const uint8_t *body, size_t body_len, char out_hex[65]);

/* Platform hook: SHA-256 (mbedTLS on ESP-IDF, OpenSSL on a PC). Returns 0 on success. */
int ce_sha256(const uint8_t *msg, size_t msg_len, uint8_t out[32]);

/* Platform hook: HMAC over two parts (a || b) without copying them together,
 * for labelled messages with a large body. Returns 0 on success. */
int ce_hmac_sha256_2(const uint8_t *key, size_t key_len, const uint8_t *a, size_t a_len,
                     const uint8_t *b, size_t b_len, uint8_t out[32]);

/* Platform hook: mbedTLS on ESP-IDF, OpenSSL on a PC. Returns 0 on success. */
int ce_hmac_sha256(const uint8_t *key, size_t key_len, const uint8_t *msg, size_t msg_len, uint8_t out[32]);

#endif /* CE_VERIFY_H */
