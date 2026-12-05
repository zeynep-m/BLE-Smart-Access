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

int ce_logbatch_tag(const ce_door_t *d, const uint8_t *body, size_t body_len, char out_hex[65])
{
    static const char label[] = "ce-logbatch/v1\n";
    uint8_t mac[32];
    if (d == NULL || body == NULL || out_hex == NULL) return -1;
    if (ce_hmac_sha256_2(d->key, CE_KEY_LEN, (const uint8_t *)label, sizeof(label) - 1, body, body_len, mac) != 0)
        return -1;
    ce_to_hex(mac, 32, out_hex);
    out_hex[64] = '\0';
    return 0;
}

/* ---- signed revocation list (ce-revlist/v1) -------------------------------------------------
 * A small in-place JSON reader for the list message, no heap. It only has to read what the CE
 * service writes, but it skips unknown keys and nested values like any JSON parser would. */

typedef struct { const char *p, *end; } ce_json_t;

enum { J_ERR = 0, J_STR, J_INT, J_NUM, J_BOOL, J_NULL, J_ARR, J_OBJ };

static void j_ws(ce_json_t *j)
{
    while (j->p < j->end && (*j->p == ' ' || *j->p == '\t' || *j->p == '\n' || *j->p == '\r')) j->p++;
}

static int j_lit(ce_json_t *j, const char *lit)
{
    size_t n = strlen(lit);
    if ((size_t)(j->end - j->p) < n || memcmp(j->p, lit, n) != 0) return 0;
    j->p += n;
    return 1;
}

/* String without escapes (escapes are allowed only in values that are skipped). */
static int j_str(ce_json_t *j, const char **s, size_t *n, int *escaped)
{
    if (j->p >= j->end || *j->p != '"') return 0;
    const char *start = ++j->p;
    *escaped = 0;
    while (j->p < j->end && *j->p != '"') {
        if ((unsigned char)*j->p < 0x20) return 0;
        if (*j->p == '\\') {
            *escaped = 1;
            if (++j->p >= j->end) return 0;
        }
        j->p++;
    }
    if (j->p >= j->end) return 0;
    *s = start;
    *n = (size_t)(j->p - start);
    j->p++;
    return 1;
}

/* Number; J_INT if it is an integer that fits in int64, J_NUM otherwise. */
static int j_num(ce_json_t *j, int64_t *v)
{
    const char *start = j->p;
    int neg = 0, big = 0;
    uint64_t acc = 0;
    if (j->p < j->end && *j->p == '-') { neg = 1; j->p++; }
    if (j->p >= j->end || *j->p < '0' || *j->p > '9') return J_ERR;
    if (*j->p == '0') j->p++;
    else while (j->p < j->end && *j->p >= '0' && *j->p <= '9') {
        if (acc > (UINT64_C(1) << 62)) big = 1; else acc = acc * 10 + (uint64_t)(*j->p - '0');
        j->p++;
    }
    if (*start == '-' ? j->p == start + 1 : j->p == start) return J_ERR;
    int frac = 0;
    if (j->p < j->end && *j->p == '.') {
        frac = 1; j->p++;
        if (j->p >= j->end || *j->p < '0' || *j->p > '9') return J_ERR;
        while (j->p < j->end && *j->p >= '0' && *j->p <= '9') j->p++;
    }
    if (j->p < j->end && (*j->p == 'e' || *j->p == 'E')) {
        frac = 1; j->p++;
        if (j->p < j->end && (*j->p == '+' || *j->p == '-')) j->p++;
        if (j->p >= j->end || *j->p < '0' || *j->p > '9') return J_ERR;
        while (j->p < j->end && *j->p >= '0' && *j->p <= '9') j->p++;
    }
    if (frac || big) return J_NUM;
    *v = neg ? -(int64_t)acc : (int64_t)acc;
    return J_INT;
}

static int j_skip(ce_json_t *j, int depth);

/* Read any value; for strings and numbers report them, nested values are skipped. */
static int j_value(ce_json_t *j, int depth, const char **s, size_t *n, int *escaped, int64_t *v)
{
    j_ws(j);
    if (j->p >= j->end) return J_ERR;
    switch (*j->p) {
    case '"': return j_str(j, s, n, escaped) ? J_STR : J_ERR;
    case 't': return j_lit(j, "true") ? J_BOOL : J_ERR;
    case 'f': return j_lit(j, "false") ? J_BOOL : J_ERR;
    case 'n': return j_lit(j, "null") ? J_NULL : J_ERR;
    case '[': case '{': {
        int kind = *j->p == '[' ? J_ARR : J_OBJ;
        return j_skip(j, depth) ? kind : J_ERR;
    }
    default: return j_num(j, v);
    }
}

static int j_skip(ce_json_t *j, int depth)
{
    const char *s; size_t n; int esc; int64_t v;
    if (depth > 8) return 0;
    char open = *j->p, close = open == '[' ? ']' : '}';
    j->p++;
    j_ws(j);
    if (j->p < j->end && *j->p == close) { j->p++; return 1; }
    for (;;) {
        if (open == '{') {
            j_ws(j);
            if (!j_str(j, &s, &n, &esc)) return 0;
            j_ws(j);
            if (j->p >= j->end || *j->p++ != ':') return 0;
        }
        if (j_value(j, depth + 1, &s, &n, &esc, &v) == J_ERR) return 0;
        j_ws(j);
        if (j->p >= j->end) return 0;
        if (*j->p == ',') { j->p++; continue; }
        if (*j->p == close) { j->p++; return 1; }
        return 0;
    }
}

static int j_key_is(const char *s, size_t n, const char *key)
{
    return strlen(key) == n && memcmp(s, key, n) == 0;
}

typedef struct {
    int has_type, type_ok;
    int has_door; int64_t door; int door_is_int;
    int has_version, version_ok; int64_t version;
    int has_ids; size_t id_count; int ids_valid;
    int has_nonce; const char *nonce; size_t nonce_len; int nonce_escaped;
    int has_config, config_ok; int has_offline; uint8_t offline_deny; int has_rssi; int rssi;
} ce_revlist_msg_t;

/* Reads userIds; with out != NULL also stores them (second pass, after every check). */
static int j_ids(ce_json_t *j, ce_revlist_msg_t *m, uint32_t *out)
{
    const char *s; size_t n; int esc; int64_t v;
    j_ws(j);
    if (j->p >= j->end) return 0;
    if (*j->p != '[') {           /* not a list: Python rejects it as BAD_BODY */
        m->has_ids = 0;
        return j_value(j, 1, &s, &n, &esc, &v) != J_ERR;
    }
    m->has_ids = 1; m->id_count = 0; m->ids_valid = 1;
    j->p++;
    j_ws(j);
    if (j->p < j->end && *j->p == ']') { j->p++; return 1; }
    for (;;) {
        int k = j_value(j, 1, &s, &n, &esc, &v);
        if (k == J_ERR) return 0;
        if (k != J_INT || v < 1 || v > (int64_t)UINT32_MAX) m->ids_valid = 0;
        else if (out != NULL && m->id_count < CE_MAX_REVOKED) out[m->id_count] = (uint32_t)v;
        m->id_count++;
        j_ws(j);
        if (j->p >= j->end) return 0;
        if (*j->p == ',') { j->p++; continue; }
        if (*j->p == ']') { j->p++; return 1; }
        return 0;
    }
}

static int j_config(ce_json_t *j, ce_revlist_msg_t *m)
{
    const char *s, *ks; size_t n, kn; int esc, kesc; int64_t v;
    m->has_config = 1; m->config_ok = 1; m->has_offline = 0; m->has_rssi = 0;
    j_ws(j);
    if (j->p >= j->end) return 0;
    if (*j->p != '{') { m->config_ok = 0; return j_value(j, 1, &s, &n, &esc, &v) != J_ERR; }
    j->p++;
    j_ws(j);
    if (j->p < j->end && *j->p == '}') { j->p++; return 1; }
    for (;;) {
        j_ws(j);
        if (!j_str(j, &ks, &kn, &kesc)) return 0;
        j_ws(j);
        if (j->p >= j->end || *j->p++ != ':') return 0;
        int k = j_value(j, 2, &s, &n, &esc, &v);
        if (k == J_ERR) return 0;
        if (!kesc && j_key_is(ks, kn, "offlineMode")) {
            m->has_offline = 1;
            if (k == J_STR && !esc && j_key_is(s, n, "enabled")) m->offline_deny = 0;
            else if (k == J_STR && !esc && j_key_is(s, n, "disabled")) m->offline_deny = 1;
            else m->config_ok = 0;
        } else if (!kesc && j_key_is(ks, kn, "rssiThreshold")) {
            m->has_rssi = 1;
            if (k == J_INT && v >= -100 && v <= 0) m->rssi = (int)v; else m->config_ok = 0;
        } else {
            m->config_ok = 0;                          /* only these two keys are allowed */
        }
        j_ws(j);
        if (j->p >= j->end) return 0;
        if (*j->p == ',') { j->p++; continue; }
        if (*j->p == '}') { j->p++; return 1; }
        return 0;
    }
}

/* Parse the whole message; returns 0 if it is not one JSON object. Later duplicates win, as in Python. */
static int ce_revlist_parse(const char *body, size_t len, ce_revlist_msg_t *m, uint32_t *ids_out)
{
    ce_json_t j = { body, body + len };
    const char *s, *ks; size_t n, kn; int esc, kesc; int64_t v;
    memset(m, 0, sizeof(*m));
    j_ws(&j);
    if (j.p >= j.end || *j.p != '{') return 0;
    j.p++;
    j_ws(&j);
    if (j.p < j.end && *j.p == '}') { j.p++; goto done; }
    for (;;) {
        j_ws(&j);
        if (!j_str(&j, &ks, &kn, &kesc)) return 0;
        j_ws(&j);
        if (j.p >= j.end || *j.p++ != ':') return 0;
        if (!kesc && j_key_is(ks, kn, "userIds")) {
            if (!j_ids(&j, m, ids_out)) return 0;
        } else if (!kesc && j_key_is(ks, kn, "config")) {
            if (!j_config(&j, m)) return 0;
        } else {
            int k = j_value(&j, 1, &s, &n, &esc, &v);
            if (k == J_ERR) return 0;
            if (kesc) { /* unknown key */ }
            else if (j_key_is(ks, kn, "type")) {
                m->has_type = 1;
                m->type_ok = k == J_STR && !esc && j_key_is(s, n, "revocation-list");
            } else if (j_key_is(ks, kn, "doorId")) {
                m->has_door = 1; m->door_is_int = k == J_INT; m->door = v;
            } else if (j_key_is(ks, kn, "version")) {
                m->has_version = 1; m->version_ok = k == J_INT; m->version = v;
            } else if (j_key_is(ks, kn, "nonce")) {
                m->has_nonce = k == J_STR; m->nonce = s; m->nonce_len = n; m->nonce_escaped = esc;
            }
        }
        j_ws(&j);
        if (j.p >= j.end) return 0;
        if (*j.p == ',') { j.p++; continue; }
        if (*j.p == '}') { j.p++; break; }
        return 0;
    }
done:
    j_ws(&j);
    return j.p == j.end;
}

static int ce_hex64_ok(const char *h)
{
    if (h == NULL) return 0;
    for (int i = 0; i < 64; i++) {
        if (!((h[i] >= '0' && h[i] <= '9') || (h[i] >= 'a' && h[i] <= 'f'))) return 0;
    }
    return h[64] == '\0';
}

ce_revlist_result_t ce_revlist_apply(ce_door_t *d, const char *body, size_t body_len,
                                     const char *tag_hex, const char *expected_nonce_hex)
{
    static const char label[] = "ce-revlist/v1\n";
    uint8_t mac[32];
    char want[64];
    uint8_t diff = 0;
    ce_revlist_msg_t m;

    /* 1. MAC first: nothing in an unsigned body is looked at. */
    if (d == NULL || body == NULL || !ce_hex64_ok(tag_hex)) return CE_REVLIST_BAD_TAG;
    if (ce_hmac_sha256_2(d->key, CE_KEY_LEN, (const uint8_t *)label, sizeof(label) - 1,
                         (const uint8_t *)body, body_len, mac) != 0) return CE_REVLIST_BAD_TAG;
    ce_to_hex(mac, 32, want);
    for (int i = 0; i < 64; i++) diff |= (uint8_t)(want[i] ^ tag_hex[i]);   /* constant time */
    if (diff != 0) return CE_REVLIST_BAD_TAG;

    /* 2. Then the same checks, in the same order, as parse_revocation_message(). */
    if (!ce_revlist_parse(body, body_len, &m, NULL)) return CE_REVLIST_BAD_BODY;
    if (!m.has_type || !m.type_ok || !m.has_version || !m.version_ok || !m.has_ids) return CE_REVLIST_BAD_BODY;
    if (!m.has_door || !m.door_is_int || m.door != (int64_t)d->door_ble_id) return CE_REVLIST_WRONG_DOOR;
    if (expected_nonce_hex == NULL || !m.has_nonce || m.nonce_escaped || m.nonce_len != strlen(expected_nonce_hex)
            || memcmp(m.nonce, expected_nonce_hex, m.nonce_len) != 0) return CE_REVLIST_STALE_RESPONSE;
    if (m.version < (int64_t)d->revoked_version) return CE_REVLIST_ROLLBACK;
    if (m.id_count > CE_MAX_REVOKED) return CE_REVLIST_TOO_MANY;
    if (!m.ids_valid || (m.has_config && !m.config_ok) || m.version > (int64_t)UINT32_MAX) return CE_REVLIST_BAD_BODY;

    /* 3. Every check passed: second pass writes the ids straight into the door state. */
    ce_revlist_parse(body, body_len, &m, d->revoked);
    ce_set_revoked(d, (uint32_t)m.version, d->revoked, m.id_count);
    if (m.has_offline) d->offline_deny = m.offline_deny;
    if (m.has_rssi) d->rssi_threshold_dbm = m.rssi;
    return CE_REVLIST_OK;
}
