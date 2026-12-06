/* See unlock_req.h. */
#include <stdbool.h>
#include <string.h>
#include "cJSON.h"
#include "unlock_req.h"

#define MAX_JSON_DEPTH 2 /* the request is one flat object; caps cJSON recursion on the BLE task */

static int
b64url_val(char c)
{
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '-') return 62;
    if (c == '_') return 63;
    return -1;
}

int
unlock_b64url_decode(const char *in, size_t in_len, uint8_t *out, size_t out_max)
{
    uint32_t acc = 0;
    int bits = 0;
    size_t o = 0;

    if (in_len % 4 == 1) {
        return -1;
    }
    for (size_t i = 0; i < in_len; i++) {
        int v = b64url_val(in[i]);
        if (v < 0) {
            return -1;
        }
        acc = (acc << 6) | (uint32_t)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            if (o >= out_max) {
                return -1;
            }
            out[o++] = (uint8_t)(acc >> bits);
            acc &= (1u << bits) - 1;
        }
    }
    if (bits > 0 && acc != 0) {
        return -1;
    }
    return (int)o;
}

/* Nesting depth of objects/arrays outside strings; false if deeper than max. */
static bool
json_depth_ok(const char *s, size_t len, int max)
{
    int depth = 0;
    bool in_str = false, esc = false;

    for (size_t i = 0; i < len; i++) {
        char c = s[i];
        if (in_str) {
            if (esc) {
                esc = false;
            } else if (c == '\\') {
                esc = true;
            } else if (c == '"') {
                in_str = false;
            }
            continue;
        }
        if (c == '"') {
            in_str = true;
        } else if (c == '{' || c == '[') {
            if (++depth > max) {
                return false;
            }
        } else if (c == '}' || c == ']') {
            depth--;
        }
    }
    return true;
}

static int
hexval(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* 8-4-4-4-12 hex digits; fills 16 bytes. */
static bool
parse_uuid(const char *s, uint8_t out[16])
{
    int n = 0;

    if (strlen(s) != UNLOCK_REQ_ID_LEN) {
        return false;
    }
    for (int i = 0; i < UNLOCK_REQ_ID_LEN;) {
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (s[i] != '-') {
                return false;
            }
            i++;
            continue;
        }
        int hi = hexval(s[i]), lo = hexval(s[i + 1]);
        if (hi < 0 || lo < 0) {
            return false;
        }
        out[n++] = (uint8_t)((hi << 4) | lo);
        i += 2;
    }
    return n == 16;
}

/* JSON number that is an integer in 1..4294967295. */
static bool
get_u32(const cJSON *obj, const char *key, uint32_t *out)
{
    const cJSON *it = cJSON_GetObjectItemCaseSensitive(obj, key);
    double d;

    if (!cJSON_IsNumber(it)) {
        return false;
    }
    d = it->valuedouble;
    if (!(d >= 1.0 && d <= 4294967295.0) || (double)(uint32_t)d != d) {
        return false;
    }
    *out = (uint32_t)d;
    return true;
}

static void
wipe_strings(cJSON *it)
{
    for (; it != NULL; it = it->next) {
        if (it->valuestring != NULL) {
            memset(it->valuestring, 0, strlen(it->valuestring));
        }
        if (it->child != NULL) {
            wipe_strings(it->child);
        }
    }
}

int
unlock_req_parse(const char *json, size_t len, unlock_req_t *out)
{
    const char *end = NULL;
    cJSON *root = NULL;
    const cJSON *it;
    uint32_t cred_door;
    int rc = -1;

    memset(out, 0, sizeof *out);
    if (json == NULL || len == 0 || strlen(json) != len || !json_depth_ok(json, len, MAX_JSON_DEPTH)) {
        return -1;
    }
    root = cJSON_ParseWithOpts(json, &end, 1); /* 1: nothing may follow the object */
    if (!cJSON_IsObject(root)) {
        goto out;
    }

    /* request_id first, so even a rejected request can be answered with its id. */
    it = cJSON_GetObjectItemCaseSensitive(root, "request_id");
    if (!cJSON_IsString(it) || !parse_uuid(it->valuestring, out->rid)) {
        goto out;
    }
    memcpy(out->request_id, it->valuestring, UNLOCK_REQ_ID_LEN + 1);

    it = cJSON_GetObjectItemCaseSensitive(root, "version");
    if (!cJSON_IsNumber(it) || it->valuedouble != 1.0) {
        goto out;
    }
    it = cJSON_GetObjectItemCaseSensitive(root, "type");
    if (!cJSON_IsString(it) || strcmp(it->valuestring, "unlock_request") != 0) {
        goto out;
    }
    if (!get_u32(root, "device_ref", &out->device_ref) ||
        !get_u32(root, "door_ble_id", &out->door_ble_id)) {
        goto out;
    }
    it = cJSON_GetObjectItemCaseSensitive(root, "credential");
    if (!cJSON_IsString(it) || strlen(it->valuestring) != UNLOCK_REQ_CRED_B64 ||
        unlock_b64url_decode(it->valuestring, UNLOCK_REQ_CRED_B64, out->cred, sizeof out->cred) !=
            CE_CRED_LEN) {
        goto out;
    }
    cred_door = ((uint32_t)out->cred[CE_OFF_DOOR] << 24) | ((uint32_t)out->cred[CE_OFF_DOOR + 1] << 16) |
                ((uint32_t)out->cred[CE_OFF_DOOR + 2] << 8) | out->cred[CE_OFF_DOOR + 3];
    if (cred_door != out->door_ble_id) {
        goto out; /* request and credential name different doors */
    }
    rc = 0;

out:
    if (root != NULL) {
        wipe_strings(root->child);
        cJSON_Delete(root);
    }
    if (rc != 0) {
        char keep[UNLOCK_REQ_ID_LEN + 1];
        uint8_t keep_rid[16];
        memcpy(keep, out->request_id, sizeof keep);
        memcpy(keep_rid, out->rid, sizeof keep_rid);
        memset(out, 0, sizeof *out);
        memcpy(out->request_id, keep, sizeof keep);
        memcpy(out->rid, keep_rid, sizeof keep_rid);
    }
    return rc;
}
