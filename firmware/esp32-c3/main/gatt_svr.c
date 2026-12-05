/*
 * Door access GATT service, BLE contract SW-T5 (contracts/ble/ble-contract.md).
 *
 * EEE skeleton (EEE-T2):
 *   - service and characteristic UUIDs from the contract
 *   - challenge characteristic, rotated every 20 s from the hardware RNG
 *   - device status characteristic
 *   - request characteristic (long/prepared writes up to 512 bytes) and
 *     response notification
 *
 * NOT integrated yet: credential verification (ce_verify), relay, logging.
 * Until then every unlock request is answered with
 * result "error", reason "internal_error". Request payloads (credentials)
 * are never logged; only their length is.
 *
 * Based on the ESP-IDF NimBLE bleprph example (Apache License 2.0).
 */

#include <inttypes.h>
#include <stdio.h>
#include <string.h>
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "host/ble_hs.h"
#include "host/ble_uuid.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"
#include "bleprph.h"

/* UUID 7f2a0000-7b4e-4c1a-9d8f-0000000000XX, bytes in little-endian order. */
#define DOOR_UUID(x) BLE_UUID128_INIT((x), 0x00, 0x00, 0x00, 0x00, 0x00, 0x8f, 0x9d, \
                                      0x1a, 0x4c, 0x4e, 0x7b, 0x00, 0x00, 0x2a, 0x7f)

const ble_uuid128_t door_svc_uuid = DOOR_UUID(0x01);
static const ble_uuid128_t door_req_uuid = DOOR_UUID(0x02);       /* Write */
static const ble_uuid128_t door_resp_uuid = DOOR_UUID(0x03);      /* Notify */
static const ble_uuid128_t door_status_uuid = DOOR_UUID(0x04);    /* Read, Notify */
static const ble_uuid128_t door_challenge_uuid = DOOR_UUID(0x05); /* Read */

static uint16_t s_req_handle;
static uint16_t s_resp_handle;
static uint16_t s_status_handle;
static uint16_t s_challenge_handle;

/* ---------- Challenge (16 random bytes, rotated every 20 s) ---------- */

#define CHALLENGE_LEN 16
#define CHALLENGE_PERIOD_US (20LL * 1000 * 1000)

static uint8_t s_challenge[CHALLENGE_LEN];
static portMUX_TYPE s_challenge_lock = portMUX_INITIALIZER_UNLOCKED;
static esp_timer_handle_t s_challenge_timer;

static void
rotate_challenge(void *arg)
{
    uint8_t fresh[CHALLENGE_LEN];

    /* True random once the BLE controller (RF) is running. */
    esp_fill_random(fresh, sizeof fresh);
    portENTER_CRITICAL(&s_challenge_lock);
    memcpy(s_challenge, fresh, CHALLENGE_LEN);
    portEXIT_CRITICAL(&s_challenge_lock);
}

/* base64url without padding; out must hold 4*ceil(len/3)+1 bytes. */
static size_t
b64url_encode(const uint8_t *in, size_t len, char *out)
{
    static const char t[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    size_t i = 0, o = 0;
    uint32_t v;

    while (i + 2 < len) {
        v = ((uint32_t)in[i] << 16) | ((uint32_t)in[i + 1] << 8) | in[i + 2];
        out[o++] = t[(v >> 18) & 63];
        out[o++] = t[(v >> 12) & 63];
        out[o++] = t[(v >> 6) & 63];
        out[o++] = t[v & 63];
        i += 3;
    }
    if (len - i == 1) {
        v = (uint32_t)in[i] << 16;
        out[o++] = t[(v >> 18) & 63];
        out[o++] = t[(v >> 12) & 63];
    } else if (len - i == 2) {
        v = ((uint32_t)in[i] << 16) | ((uint32_t)in[i + 1] << 8);
        out[o++] = t[(v >> 18) & 63];
        out[o++] = t[(v >> 12) & 63];
        out[o++] = t[(v >> 6) & 63];
    }
    out[o] = '\0';
    return o;
}

/* ---------- Request / response ---------- */

#define REQ_MAX_LEN 512 /* largest ATT attribute value */
static uint8_t s_req_buf[REQ_MAX_LEN + 1];

/* Copy the request_id (UUID characters only) out of the compact JSON request. */
static void
extract_request_id(const char *json, char out[37])
{
    static const char key[] = "\"request_id\":\"";
    const char *p = strstr(json, key);
    size_t n = 0;

    out[0] = '\0';
    if (p == NULL) {
        return;
    }
    p += sizeof key - 1;
    while (n < 36 && p[n] != '\0' && p[n] != '"') {
        char c = p[n];
        int ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') ||
                 (c >= 'A' && c <= 'F') || c == '-';
        if (!ok) {
            out[0] = '\0';
            return;
        }
        out[n] = c;
        n++;
    }
    out[n] = '\0';
}

static int
handle_unlock_request(uint16_t conn_handle, struct os_mbuf *om)
{
    uint16_t len = OS_MBUF_PKTLEN(om);
    uint16_t copied = 0;
    char request_id[37];
    char resp[192];
    struct os_mbuf *txom;
    int n, rc;

    /* Length only: credentials must never be logged. */
    MODLOG_DFLT(INFO, "unlock_request received: %u bytes\n", (unsigned)len);

    if (len == 0 || len > REQ_MAX_LEN) {
        return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    }
    if (ble_hs_mbuf_to_flat(om, s_req_buf, REQ_MAX_LEN, &copied) != 0) {
        return BLE_ATT_ERR_UNLIKELY;
    }
    s_req_buf[copied] = '\0';

    extract_request_id((const char *)s_req_buf, request_id);

    /* Skeleton answer until ce_verify is integrated. */
    n = snprintf(resp, sizeof resp,
                 "{\"version\":1,\"type\":\"unlock_result\",\"request_id\":\"%s\","
                 "\"result\":\"error\",\"reason\":\"internal_error\"}",
                 request_id);
    memset(s_req_buf, 0, sizeof s_req_buf);

    txom = ble_hs_mbuf_from_flat(resp, n);
    if (txom == NULL) {
        return 0;
    }
    rc = ble_gatts_notify_custom(conn_handle, s_resp_handle, txom);
    MODLOG_DFLT(INFO, "unlock_result notify: %d bytes, rc=%d\n", n, rc);
    return 0;
}

/* ---------- Access callback ---------- */

static int
door_access(uint16_t conn_handle, uint16_t attr_handle,
            struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    char buf[128];
    int n, rc;

    switch (ctxt->op) {
    case BLE_GATT_ACCESS_OP_READ_CHR:
        if (attr_handle == s_challenge_handle) {
            uint8_t ch[CHALLENGE_LEN];
            char ch_b64[25];

            portENTER_CRITICAL(&s_challenge_lock);
            memcpy(ch, s_challenge, CHALLENGE_LEN);
            portEXIT_CRITICAL(&s_challenge_lock);
            b64url_encode(ch, CHALLENGE_LEN, ch_b64);
            n = snprintf(buf, sizeof buf,
                         "{\"version\":1,\"type\":\"challenge\",\"challenge\":\"%s\"}",
                         ch_b64);
            MODLOG_DFLT(INFO, "challenge read; conn_handle=%d\n", conn_handle);
        } else if (attr_handle == s_status_handle) {
            n = snprintf(buf, sizeof buf,
                         "{\"version\":1,\"type\":\"device_status\",\"device_ref\":%" PRIu32
                         ",\"door_ble_id\":%" PRIu32 ",\"state\":\"%s\"}",
                         (uint32_t)DOOR_DEVICE_REF, (uint32_t)DOOR_BLE_ID,
                         door_cfg()->provisioned ? "ready" : "error");
        } else {
            return BLE_ATT_ERR_UNLIKELY;
        }
        rc = os_mbuf_append(ctxt->om, buf, n);
        return rc == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;

    case BLE_GATT_ACCESS_OP_WRITE_CHR:
        if (attr_handle == s_req_handle) {
            return handle_unlock_request(conn_handle, ctxt->om);
        }
        return BLE_ATT_ERR_UNLIKELY;

    default:
        return BLE_ATT_ERR_UNLIKELY;
    }
}

static const struct ble_gatt_svc_def gatt_svr_svcs[] = {
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = &door_svc_uuid.u,
        .characteristics = (struct ble_gatt_chr_def[])
        { {
                .uuid = &door_req_uuid.u,
                .access_cb = door_access,
                .flags = BLE_GATT_CHR_F_WRITE,
                .val_handle = &s_req_handle,
            }, {
                .uuid = &door_resp_uuid.u,
                .access_cb = door_access,
                .flags = BLE_GATT_CHR_F_NOTIFY,
                .val_handle = &s_resp_handle,
            }, {
                .uuid = &door_status_uuid.u,
                .access_cb = door_access,
                .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_NOTIFY,
                .val_handle = &s_status_handle,
            }, {
                .uuid = &door_challenge_uuid.u,
                .access_cb = door_access,
                .flags = BLE_GATT_CHR_F_READ,
                .val_handle = &s_challenge_handle,
            }, {
                0, /* No more characteristics. */
            }
        },
    },
    {
        0, /* No more services. */
    },
};

void
gatt_svr_register_cb(struct ble_gatt_register_ctxt *ctxt, void *arg)
{
    char buf[BLE_UUID_STR_LEN];

    switch (ctxt->op) {
    case BLE_GATT_REGISTER_OP_SVC:
        MODLOG_DFLT(DEBUG, "registered service %s with handle=%d\n",
                    ble_uuid_to_str(ctxt->svc.svc_def->uuid, buf),
                    ctxt->svc.handle);
        break;
    case BLE_GATT_REGISTER_OP_CHR:
        MODLOG_DFLT(DEBUG, "registering characteristic %s with "
                    "def_handle=%d val_handle=%d\n",
                    ble_uuid_to_str(ctxt->chr.chr_def->uuid, buf),
                    ctxt->chr.def_handle,
                    ctxt->chr.val_handle);
        break;
    case BLE_GATT_REGISTER_OP_DSC:
        MODLOG_DFLT(DEBUG, "registering descriptor %s with handle=%d\n",
                    ble_uuid_to_str(ctxt->dsc.dsc_def->uuid, buf),
                    ctxt->dsc.handle);
        break;
    default:
        break;
    }
}

int
gatt_svr_init(void)
{
    const esp_timer_create_args_t timer_args = {
        .callback = rotate_challenge,
        .name = "challenge",
    };
    int rc;

    ble_svc_gap_init();
    ble_svc_gatt_init();

    rc = ble_gatts_count_cfg(gatt_svr_svcs);
    if (rc != 0) {
        return rc;
    }
    rc = ble_gatts_add_svcs(gatt_svr_svcs);
    if (rc != 0) {
        return rc;
    }

    /* First challenge now, then every 20 s (BLE contract: ring of 3 x 20 s). */
    rotate_challenge(NULL);
    rc = esp_timer_create(&timer_args, &s_challenge_timer);
    if (rc == 0) {
        rc = esp_timer_start_periodic(s_challenge_timer, CHALLENGE_PERIOD_US);
    }
    return rc;
}
