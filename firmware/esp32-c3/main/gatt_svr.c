/*
 * Door access GATT service, BLE contract SW-T5 (contracts/ble/ble-contract.md).
 * EEE firmware (EEE-T2, EEE-T7, EEE-T9, EEE-T10): request/response, status and challenge
 * characteristics; requests are validated against the contract (unlock_req.c), credentials
 * are verified with CE's ce_verify, every decision is logged to flash before the answer,
 * and a valid one pulses the lock relay. Credentials and challenges are never logged.
 * Based on the ESP-IDF NimBLE bleprph example (Apache License 2.0).
 */
#include <inttypes.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "host/ble_hs.h"
#include "host/ble_uuid.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"
#include "bleprph.h"
#include "ce_verify.h"
#include "relay.h"
#include "access_log.h"
#include "unlock_req.h"
#include "sdkconfig.h"

static const char *TAG = "DOOR_GATT";

/* UUID 7f2a0000-7b4e-4c1a-9d8f-0000000000XX, bytes in little-endian order. */
#define DOOR_UUID(x) BLE_UUID128_INIT((x), 0x00, 0x00, 0x00, 0x00, 0x00, 0x8f, 0x9d, \
                                      0x1a, 0x4c, 0x4e, 0x7b, 0x00, 0x00, 0x2a, 0x7f)
const ble_uuid128_t door_svc_uuid = DOOR_UUID(0x01);
static const ble_uuid128_t door_req_uuid = DOOR_UUID(0x02);       /* Write */
static const ble_uuid128_t door_resp_uuid = DOOR_UUID(0x03);      /* Notify */
static const ble_uuid128_t door_status_uuid = DOOR_UUID(0x04);    /* Read, Notify */
static const ble_uuid128_t door_challenge_uuid = DOOR_UUID(0x05); /* Read */
static uint16_t s_req_handle, s_resp_handle, s_status_handle, s_challenge_handle;

/* Door policy until the signed revocation list (Wi-Fi sync) delivers config. */
#define CHALLENGE_PERIOD_US (20LL * 1000 * 1000)
#define RSSI_THRESHOLD_DBM  (-100)               /* permissive until EEE calibrates (OQ-9) */
#if CONFIG_DOOR_DEV_ALLOW_UNSYNCED
#define OFFLINE_DENY        0   /* TEST ONLY: unlock before any revocation sync, flagged offline */
#else
#define OFFLINE_DENY        1   /* fail closed: no unlock until a signed revocation list is synced */
#endif
#define MAX_SYNC_AGE_MS     (10u * 60u * 1000u)
#define UNLOCK_PULSE_MS     3000                 /* short pulse: the solenoid is not continuous duty */

static ce_door_t s_door;
static SemaphoreHandle_t s_door_lock;            /* ce_door_t is not thread-safe */
static esp_timer_handle_t s_challenge_timer;

static void
rotate_challenge(void *arg)
{
    uint8_t fresh[CE_CHALLENGE_LEN];

    esp_fill_random(fresh, sizeof fresh);        /* true random once BLE (RF) runs */
    xSemaphoreTake(s_door_lock, portMAX_DELAY);
    ce_rotate_challenge(&s_door, fresh);
    xSemaphoreGive(s_door_lock);
}

/* ---------- base64url (no padding) ---------- */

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

/* ---------- request_id reuse (contract: reused request IDs -> replayed_request) ---------- */

#define REQ_ID_CACHE 32 /* recent ids since boot; the challenge ring makes older credentials stale */
static uint8_t s_req_ids[REQ_ID_CACHE][16];
static uint8_t s_req_ids_count, s_req_ids_next;

/* True if this id was already used; otherwise remembers it. BLE host task only. */
static bool
request_id_reused(const uint8_t rid[16])
{
    for (int i = 0; i < s_req_ids_count; i++) {
        if (memcmp(s_req_ids[i], rid, 16) == 0) {
            return true;
        }
    }
    memcpy(s_req_ids[s_req_ids_next], rid, 16);
    s_req_ids_next = (s_req_ids_next + 1) % REQ_ID_CACHE;
    if (s_req_ids_count < REQ_ID_CACHE) {
        s_req_ids_count++;
    }
    return false;
}

/* CE door reason -> BLE result/reason (BLE contract, "Response field constraints"). */
static void
map_reason(ce_reason_t r, const char **result, const char **reason)
{
    switch (r) {
    case CE_OK:              *result = "granted"; *reason = NULL; break;
    case CE_BAD_FORMAT:      *result = "error";   *reason = "invalid_payload"; break;
    case CE_STALE_CHALLENGE: *result = "denied";  *reason = "expired_credential"; break;
    case CE_REPLAYED:        *result = "denied";  *reason = "replayed_request"; break;
    case CE_RATE_LIMITED:    *result = "denied";  *reason = "device_busy"; break;
    default:                 *result = "denied";  *reason = "not_authorized"; break;
    }
}

static void
send_result(uint16_t conn_handle, const char *request_id, const char *result, const char *reason)
{
    char resp[192];
    struct os_mbuf *om;
    int n, rc;

    if (reason == NULL) {
        n = snprintf(resp, sizeof resp,
                     "{\"version\":1,\"type\":\"unlock_result\",\"request_id\":\"%s\","
                     "\"result\":\"%s\",\"reason\":null}", request_id, result);
    } else {
        n = snprintf(resp, sizeof resp,
                     "{\"version\":1,\"type\":\"unlock_result\",\"request_id\":\"%s\","
                     "\"result\":\"%s\",\"reason\":\"%s\"}", request_id, result, reason);
    }
    om = ble_hs_mbuf_from_flat(resp, n);
    if (om == NULL) {
        return;
    }
    rc = ble_gatts_notify_custom(conn_handle, s_resp_handle, om);
    ESP_LOGI(TAG, "unlock_result %s/%s notify rc=%d", result, reason ? reason : "null", rc);
}

#define REQ_MAX_LEN 512 /* largest ATT attribute value */
static char s_req[REQ_MAX_LEN + 1];
static unlock_req_t s_ureq;

/* Log a rejection that happened before ce_verify ran, then answer. */
static void
reject_early(uint16_t conn_handle, const char *request_id, ce_reason_t r, int8_t rssi, bool rssi_ok,
             const char *result, const char *reason)
{
    if (access_log_append(r, NULL, rssi, rssi_ok, NULL) != ESP_OK) {
        ESP_LOGW(TAG, "access log write failed (request already rejected)");
    }
    send_result(conn_handle, request_id, result, reason);
}

static int
handle_unlock_request(uint16_t conn_handle, struct os_mbuf *om)
{
    uint16_t len = OS_MBUF_PKTLEN(om), copied = 0;
    const char *result, *reason;
    ce_ids_t ids = {0};
    ce_reason_t r;
    int8_t rssi = 0;
    uint32_t log_seq = 0;

    ESP_LOGI(TAG, "unlock_request received: %u bytes", (unsigned)len); /* length only */
    if (len == 0 || len > REQ_MAX_LEN) {
        return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    }
    if (ble_hs_mbuf_to_flat(om, s_req, REQ_MAX_LEN, &copied) != 0) {
        return BLE_ATT_ERR_UNLIKELY;
    }
    s_req[copied] = '\0';

    /* Full validation against the BLE contract (malformed JSON, version, type, ids,
     * credential encoding, request/credential door mismatch -> invalid_payload). */
    if (unlock_req_parse(s_req, copied, &s_ureq) != 0) {
        reject_early(conn_handle, s_ureq.request_id, CE_BAD_FORMAT, 0, false, "error", "invalid_payload");
        goto done;
    }
    if (!door_cfg()->provisioned) {
        send_result(conn_handle, s_ureq.request_id, "error", "internal_error");
        goto done;
    }
    if (request_id_reused(s_ureq.rid)) {
        reject_early(conn_handle, s_ureq.request_id, CE_REPLAYED, 0, false, "denied", "replayed_request");
        goto done;
    }
    if (s_ureq.door_ble_id != door_cfg()->door_ble_id || s_ureq.device_ref != door_cfg()->device_ref) {
        reject_early(conn_handle, s_ureq.request_id, CE_WRONG_DOOR, 0, false, "denied", "not_authorized");
        goto done;
    }
    /* Proximity must be measured: an unknown RSSI never passes the threshold. */
    if (ble_gap_conn_rssi(conn_handle, &rssi) != 0) {
        ESP_LOGW(TAG, "RSSI unavailable: request refused");
        reject_early(conn_handle, s_ureq.request_id, CE_TOO_FAR, 0, false, "denied", "not_authorized");
        goto done;
    }

    xSemaphoreTake(s_door_lock, portMAX_DELAY);
    r = ce_verify(&s_door, s_ureq.cred, sizeof s_ureq.cred, rssi, CE_SYNC_NEVER, &ids);
    xSemaphoreGive(s_door_lock);

    ESP_LOGI(TAG, "ce_verify reason=%d rssi=%d dBm user=%" PRIu32 " offline=%d",
             (int)r, rssi, ids.authentic ? ids.user_ble_id : 0, ids.offline);
    /* The record is in flash before the door answers (offline-sync contract). A grant
     * that cannot be logged is refused: no unlock without an audit record. */
    if (access_log_append(r, &ids, rssi, true, &log_seq) != ESP_OK && r == CE_OK) {
        ESP_LOGE(TAG, "access log write failed: unlock refused");
        send_result(conn_handle, s_ureq.request_id, "error", "internal_error");
        goto done;
    }
    /* Drive the lock before answering, so the answer reports what actually happened:
     * the relay is switched on only if its off timer is running. */
    if (r == CE_OK) {
        bool actuated = relay_unlock_async(UNLOCK_PULSE_MS) == ESP_OK;
        esp_err_t log_result = access_log_finish_grant(log_seq, actuated);
        if (!actuated || log_result != ESP_OK) {
            ESP_LOGE(TAG, "relay or actuation log failed: reporting error");
            send_result(conn_handle, s_ureq.request_id, "error", "internal_error");
            goto done;
        }
    }
    map_reason(r, &result, &reason);
    send_result(conn_handle, s_ureq.request_id, result, reason);

done:
    memset(s_req, 0, sizeof s_req);
    memset(&s_ureq, 0, sizeof s_ureq);
    memset(&ids, 0, sizeof ids);
    return 0;
}

/* ---------- GATT ---------- */

static int
door_access(uint16_t conn_handle, uint16_t attr_handle,
            struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    char buf[128];
    int n;

    if (ctxt->op == BLE_GATT_ACCESS_OP_READ_CHR) {
        if (attr_handle == s_challenge_handle) {
            uint8_t ch[CE_CHALLENGE_LEN];
            char ch_b64[25];
            const uint8_t *cur;

            xSemaphoreTake(s_door_lock, portMAX_DELAY);
            cur = ce_current_challenge(&s_door);
            if (cur != NULL) {
                memcpy(ch, cur, CE_CHALLENGE_LEN);
            }
            xSemaphoreGive(s_door_lock);
            if (cur == NULL) {
                return BLE_ATT_ERR_UNLIKELY;
            }
            b64url_encode(ch, CE_CHALLENGE_LEN, ch_b64);
            n = snprintf(buf, sizeof buf,
                         "{\"version\":1,\"type\":\"challenge\",\"challenge\":\"%s\"}", ch_b64);
        } else if (attr_handle == s_status_handle) {
            n = snprintf(buf, sizeof buf,
                         "{\"version\":1,\"type\":\"device_status\",\"device_ref\":%" PRIu32
                         ",\"door_ble_id\":%" PRIu32 ",\"state\":\"%s\"}",
                         (uint32_t)DOOR_DEVICE_REF, (uint32_t)DOOR_BLE_ID,
                         door_cfg()->provisioned ? "ready" : "error");
        } else {
            return BLE_ATT_ERR_UNLIKELY;
        }
        return os_mbuf_append(ctxt->om, buf, n) == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
    }
    if (ctxt->op == BLE_GATT_ACCESS_OP_WRITE_CHR && attr_handle == s_req_handle) {
        return handle_unlock_request(conn_handle, ctxt->om);
    }
    return BLE_ATT_ERR_UNLIKELY;
}

static const struct ble_gatt_svc_def gatt_svr_svcs[] = {
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = &door_svc_uuid.u,
        .characteristics = (struct ble_gatt_chr_def[]) { {
                .uuid = &door_req_uuid.u, .access_cb = door_access,
                .flags = BLE_GATT_CHR_F_WRITE, .val_handle = &s_req_handle,
            }, {
                .uuid = &door_resp_uuid.u, .access_cb = door_access,
                .flags = BLE_GATT_CHR_F_NOTIFY, .val_handle = &s_resp_handle,
            }, {
                .uuid = &door_status_uuid.u, .access_cb = door_access,
                .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_NOTIFY, .val_handle = &s_status_handle,
            }, {
                .uuid = &door_challenge_uuid.u, .access_cb = door_access,
                .flags = BLE_GATT_CHR_F_READ, .val_handle = &s_challenge_handle,
            }, {
                0,
            }
        },
    },
    {
        0,
    },
};

void
gatt_svr_register_cb(struct ble_gatt_register_ctxt *ctxt, void *arg)
{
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
    if (rc == 0) {
        rc = ble_gatts_add_svcs(gatt_svr_svcs);
    }
    if (rc != 0) {
        return rc;
    }

    s_door_lock = xSemaphoreCreateMutex();
    ce_door_init(&s_door, door_cfg()->door_ble_id, door_cfg()->door_key,
                 RSSI_THRESHOLD_DBM, OFFLINE_DENY, MAX_SYNC_AGE_MS);
    ce_set_revoked(&s_door, 0, NULL, 0);
#if CONFIG_DOOR_DEV_ALLOW_UNSYNCED
    ESP_LOGW(TAG, "TEST BUILD: unlocks allowed without a revocation sync (DOOR_DEV_ALLOW_UNSYNCED)");
#else
    ESP_LOGI(TAG, "no revocation sync yet: unlocks refused until a signed list is applied");
#endif

    rotate_challenge(NULL); /* first challenge now, then every 20 s (ring of 3) */
    rc = esp_timer_create(&timer_args, &s_challenge_timer);
    if (rc == 0) {
        rc = esp_timer_start_periodic(s_challenge_timer, CHALLENGE_PERIOD_US);
    }
    return rc;
}
