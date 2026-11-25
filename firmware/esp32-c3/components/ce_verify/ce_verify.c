#include "ce_verify.h"

#include <string.h>

/* Constant-time comparison for MAC tags. */
static int ct_equal(const uint8_t *a, const uint8_t *b, size_t n)
{
    uint8_t diff = 0;
    for (size_t i = 0; i < n; i++) diff |= (uint8_t)(a[i] ^ b[i]);
    return diff == 0;
}

static uint32_t be32(const uint8_t *p)
{
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

void ce_door_init(ce_door_t *d, uint32_t door_ble_id, const uint8_t key[CE_KEY_LEN],
                  int rssi_threshold_dbm, uint8_t offline_deny, uint32_t max_sync_age_ms)
{
    memset(d, 0, sizeof(*d));
    d->door_ble_id = door_ble_id;
    memcpy(d->key, key, CE_KEY_LEN);
    d->rssi_threshold_dbm = rssi_threshold_dbm;
    d->offline_deny = offline_deny ? 1 : 0;
    d->max_sync_age_ms = max_sync_age_ms;
}

void ce_set_config(ce_door_t *d, int rssi_threshold_dbm, uint8_t offline_deny)
{
    d->rssi_threshold_dbm = rssi_threshold_dbm;
    d->offline_deny = offline_deny ? 1 : 0;
}

void ce_rotate_challenge(ce_door_t *d, const uint8_t fresh[CE_CHALLENGE_LEN])
{
    ce_slot_t *s = &d->ring[d->ring_next];
    memset(s, 0, sizeof(*s));
    memcpy(s->challenge, fresh, CE_CHALLENGE_LEN);
    s->in_use = 1;
    d->ring_next = (uint8_t)((d->ring_next + 1) % CE_RING_SIZE);
}

const uint8_t *ce_current_challenge(const ce_door_t *d)
{
    const ce_slot_t *s = &d->ring[(d->ring_next + CE_RING_SIZE - 1) % CE_RING_SIZE];
    return s->in_use ? s->challenge : NULL;
}

int ce_set_revoked(ce_door_t *d, uint32_t version, const uint32_t *ids, size_t count)
{
    if (count > CE_MAX_REVOKED) return -1;
    /* insertion sort: lists are small and this runs once per sync */
    for (size_t i = 0; i < count; i++) {
        uint32_t v = ids[i];
        size_t j = i;
        while (j > 0 && d->revoked[j - 1] > v) {
            d->revoked[j] = d->revoked[j - 1];
            j--;
        }
        d->revoked[j] = v;
    }
    d->revoked_count = (uint16_t)count;
    d->revoked_version = version;
    return 0;
}

static int is_revoked(const ce_door_t *d, uint32_t user_ble_id)
{
    size_t lo = 0, hi = d->revoked_count;
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        if (d->revoked[mid] == user_ble_id) return 1;
        if (d->revoked[mid] < user_ble_id) lo = mid + 1; else hi = mid;
    }
    return 0;
}

ce_reason_t ce_verify(ce_door_t *d, const uint8_t *cred, size_t len, int rssi_dbm,
                      uint32_t sync_age_ms, ce_ids_t *out)
{
    const uint8_t offline = (sync_age_ms == CE_SYNC_NEVER || sync_age_ms > d->max_sync_age_ms) ? 1 : 0;
    if (out) { memset(out, 0, sizeof(*out)); out->offline = offline; }

    if (cred == NULL || len != CE_CRED_LEN || cred[0] != CE_CRED_VERSION || cred[1] != 0) return CE_BAD_FORMAT;
    if (rssi_dbm < d->rssi_threshold_dbm) return CE_TOO_FAR;
    if (be32(cred + CE_OFF_DOOR) != d->door_ble_id) return CE_WRONG_DOOR;

    ce_slot_t *slot = NULL;
    for (size_t i = 0; i < CE_RING_SIZE; i++) {
        if (d->ring[i].in_use && memcmp(d->ring[i].challenge, cred + CE_OFF_CHALLENGE, CE_CHALLENGE_LEN) == 0) {
            slot = &d->ring[i];
            break;
        }
    }
    if (slot == NULL) return CE_STALE_CHALLENGE;

    uint8_t tag[32];
    if (ce_hmac_sha256(d->key, CE_KEY_LEN, cred, CE_SIGNED_LEN, tag) != 0) return CE_BAD_SIGNATURE;
    if (!ct_equal(tag, cred + CE_SIGNED_LEN, 32)) return CE_BAD_SIGNATURE;

    /* From here on the fields are authentic. */
    const uint8_t *nonce = cred + CE_OFF_NONCE;
    const uint32_t user_ble_id = be32(cred + CE_OFF_USER);
    if (out) {
        out->user_ble_id = user_ble_id;
        memcpy(out->nonce, nonce, CE_NONCE_LEN);
        out->authentic = 1;
    }

    if (is_revoked(d, user_ble_id)) return CE_REVOKED;
    if (offline && d->offline_deny) return CE_OFFLINE_NOT_ALLOWED;
    for (size_t i = 0; i < slot->seen_count; i++) {
        if (memcmp(slot->seen[i], nonce, CE_NONCE_LEN) == 0) return CE_REPLAYED;
    }
    if (slot->seen_count >= CE_MAX_SEEN_PER_CHALLENGE) return CE_RATE_LIMITED;
    memcpy(slot->seen[slot->seen_count], nonce, CE_NONCE_LEN);
    slot->seen_count++;
    return CE_OK;
}

int ce_revreq_tag(const ce_door_t *d, const char *nonce_hex, char out_hex[65])
{
    static const char label[] = "ce-revreq/v1\n";
    static const char hexd[] = "0123456789abcdef";
    char msg[sizeof(label) - 1 + 10 + 1 + 32];
    size_t n = 0;
    char digits[10];
    int nd = 0;
    uint32_t v = d->door_ble_id;
    uint8_t mac[32];

    if (nonce_hex == NULL || out_hex == NULL) return -1;
    for (int i = 0; i < 32; i++) {
        char ch = nonce_hex[i];
        if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) return -1;
    }
    if (nonce_hex[32] != '\0') return -1;

    memcpy(msg, label, sizeof(label) - 1);
    n = sizeof(label) - 1;
    do { digits[nd++] = (char)('0' + v % 10); v /= 10; } while (v != 0);
    while (nd > 0) msg[n++] = digits[--nd];
    msg[n++] = '\n';
    memcpy(msg + n, nonce_hex, 32);
    n += 32;

    if (ce_hmac_sha256(d->key, CE_KEY_LEN, (const uint8_t *)msg, n, mac) != 0) return -1;
    for (int i = 0; i < 32; i++) {
        out_hex[2 * i] = hexd[mac[i] >> 4];
        out_hex[2 * i + 1] = hexd[mac[i] & 0x0f];
    }
    out_hex[64] = '\0';
    return 0;
}

static size_t ce_put_u32(char *out, uint32_t v)
{
    char digits[10];
    size_t nd = 0, n = 0;
    do { digits[nd++] = (char)('0' + v % 10); v /= 10; } while (v != 0);
    while (nd > 0) out[n++] = digits[--nd];
    return n;
}

static void ce_to_hex(const uint8_t *in, size_t len, char *out)
{
    static const char hexd[] = "0123456789abcdef";
    for (size_t i = 0; i < len; i++) {
        out[2 * i] = hexd[in[i] >> 4];
        out[2 * i + 1] = hexd[in[i] & 0x0f];
    }
}

int ce_logack_verify(const ce_door_t *d, const uint8_t *body, size_t body_len, uint32_t ack_up_to,
                     const char *tag_hex)
{
    static const char label[] = "ce-logack/v1\n";
    char msg[sizeof(label) - 1 + 10 + 1 + 10 + 1 + 64];
    char want[64];
    uint8_t digest[32], mac[32];
    uint8_t diff = 0;
    size_t n;

    if (d == NULL || body == NULL || tag_hex == NULL) return 0;
    for (int i = 0; i < 64; i++) {
        char ch = tag_hex[i];
        if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) return 0;
    }
    if (tag_hex[64] != '\0') return 0;
    if (ce_sha256(body, body_len, digest) != 0) return 0;

    memcpy(msg, label, sizeof(label) - 1);
    n = sizeof(label) - 1;
    n += ce_put_u32(msg + n, d->door_ble_id);
    msg[n++] = '\n';
    n += ce_put_u32(msg + n, ack_up_to);
    msg[n++] = '\n';
    ce_to_hex(digest, 32, msg + n);
    n += 64;

    if (ce_hmac_sha256(d->key, CE_KEY_LEN, (const uint8_t *)msg, n, mac) != 0) return 0;
    ce_to_hex(mac, 32, want);
    for (int i = 0; i < 64; i++) diff |= (uint8_t)(want[i] ^ tag_hex[i]);   /* constant time */
    return diff == 0;
}
