/*
 * Door <-> backend sync over Wi-Fi. See door_sync.h.
 *
 * All cryptography is CE's ce_verify component (ce_revreq_tag, ce_revlist_apply, ce_logbatch_tag,
 * ce_logack_verify); this file only moves bytes. The backend never checks the MACs itself: it passes
 * them to the CE security service.
 */
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "esp_event.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"
#include "nvs.h"
#include "access_log.h"
#include "bleprph.h"
#include "door_sync.h"

static const char *TAG = "DOOR_SYNC";

#define SYNC_PERIOD_MS      60000u      /* well inside the door's 10 min max sync age */
#define RETRY_PERIOD_MS     15000u      /* after a failed sync or while BLE is busy */
#define HTTP_TIMEOUT_MS     10000
#define REVLIST_MAX         6144        /* 256 ids x 11 chars + envelope */
#define BATCH_RECORDS       20          /* ~4 KB per upload */
#define BATCH_MAX           (BATCH_RECORDS * 230 + 160)
#define ACK_MAX             256
#define MAX_BATCHES_PER_RUN 10

#define WIFI_UP_BIT BIT0

/* Log upload stays off until CE, SW and EEE agree how ACTUATION_PENDING / ACTUATION_FAILED records
 * (#87) are reported: today build_batch() would send them as GRANTED. Revocation sync is unaffected. */
#ifndef DOOR_SYNC_UPLOAD_LOGS
#define DOOR_SYNC_UPLOAD_LOGS 0
#endif

static char s_ssid[33], s_pass[65], s_url[96];
static EventGroupHandle_t s_wifi;
static volatile bool s_ble_busy;
static volatile int64_t s_last_sync_us = -1;   /* -1: never since boot */

/* ---------- sync age, BLE busy ---------- */

uint32_t
door_sync_age_ms(void)
{
    int64_t last = s_last_sync_us;
    if (last < 0) {
        return CE_SYNC_NEVER;
    }
    int64_t age = (esp_timer_get_time() - last) / 1000;
    return age >= (int64_t)CE_SYNC_NEVER ? CE_SYNC_NEVER - 1 : (uint32_t)age;
}

void
door_sync_ble_connected(bool connected)
{
    s_ble_busy = connected;
}

/* ---------- revocation list persistence (namespace "revl", default NVS partition) ---------- */

typedef struct __attribute__((packed)) {
    uint8_t  format;              /* 1 */
    uint8_t  offline_deny;
    int16_t  rssi_threshold_dbm;
    uint32_t version;
    uint16_t count;
} revl_header_t;

/* Header and ids are stored as ONE blob: a single nvs_set_blob() is atomic, so a power cut leaves either
 * the old list or the new one, never new ids with an old header (which could un-revoke a user). */
static uint8_t s_blob[sizeof(revl_header_t) + sizeof(uint32_t) * CE_MAX_REVOKED];

static bool
save_list(const ce_door_t *d)
{
    revl_header_t h = {2, d->offline_deny, (int16_t)d->rssi_threshold_dbm, d->revoked_version, d->revoked_count};
    size_t len = sizeof h + sizeof(uint32_t) * d->revoked_count;
    memcpy(s_blob, &h, sizeof h);
    memcpy(s_blob + sizeof h, d->revoked, sizeof(uint32_t) * d->revoked_count);

    nvs_handle_t nvs;
    esp_err_t err = nvs_open("revl", NVS_READWRITE, &nvs);
    if (err == ESP_OK) {
        err = nvs_set_blob(nvs, "list", s_blob, len);
        if (err == ESP_OK) err = nvs_commit(nvs);
        nvs_close(nvs);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "revocation list not persisted (%s)", esp_err_to_name(err));
        return false;
    }
    return true;
}

/* Restores only the revoked ids and their version, so a revoked user stays revoked after a reboot and an
 * older list cannot be replayed (rollback check). The door's policy (offline_deny, RSSI threshold) is NOT
 * restored: it stays at the build default until the first accepted sync of this boot (ADR-0003), so the
 * normal build still refuses unlocks after a reboot until a signed list is applied. */
void
door_sync_restore(ce_door_t *d)
{
    static uint32_t ids[CE_MAX_REVOKED];   /* aligned copy: the ids sit at an odd offset in the blob */
    revl_header_t h;
    size_t len = sizeof s_blob;
    nvs_handle_t nvs;
    esp_err_t err = nvs_open("revl", NVS_READONLY, &nvs);

    if (err == ESP_ERR_NVS_NOT_FOUND) {
        ESP_LOGI(TAG, "no stored revocation list (first boot or never synced)");
        return;
    }
    if (err == ESP_OK) {
        err = nvs_get_blob(nvs, "list", s_blob, &len);
        nvs_close(nvs);
    }
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        ESP_LOGI(TAG, "no stored revocation list (first boot or never synced)");
        return;
    }
    if (err == ESP_OK && len >= sizeof h) {
        memcpy(&h, s_blob, sizeof h);
    }
    if (err != ESP_OK || len < sizeof h || h.format != 2 || h.count > CE_MAX_REVOKED ||
        len != sizeof h + sizeof(uint32_t) * h.count ||
        (memcpy(ids, s_blob + sizeof h, sizeof(uint32_t) * h.count), ce_set_revoked(d, h.version, ids, h.count)) != 0) {
        /* Fail closed: a list exists but cannot be read, so refuse until a fresh list is accepted. */
        ESP_LOGE(TAG, "stored revocation list unreadable (%s): refusing unlocks until the next sync",
                 esp_err_to_name(err));
        ce_set_config(d, d->rssi_threshold_dbm, 1);
        return;
    }
    ESP_LOGI(TAG, "restored revocation list v%" PRIu32 ": %u users (policy applies after the first sync)",
             h.version, (unsigned)h.count);
}

/* ---------- HTTP helpers ---------- */

typedef struct {
    char  *body;
    size_t cap, len;
    bool   overflow;
    char   tag[65];
} http_ctx_t;

static esp_err_t
on_http_event(esp_http_client_event_t *evt)
{
    http_ctx_t *ctx = evt->user_data;
    if (evt->event_id == HTTP_EVENT_ON_HEADER && strcasecmp(evt->header_key, "x-ce-tag") == 0) {
        strncpy(ctx->tag, evt->header_value, sizeof ctx->tag - 1);
        ctx->tag[sizeof ctx->tag - 1] = '\0';
    } else if (evt->event_id == HTTP_EVENT_ON_DATA && evt->data_len > 0) {
        if (ctx->len + (size_t)evt->data_len >= ctx->cap) {
            ctx->overflow = true;
        } else {
            memcpy(ctx->body + ctx->len, evt->data, evt->data_len);
            ctx->len += evt->data_len;
            ctx->body[ctx->len] = '\0';
        }
    }
    return ESP_OK;
}

/* One request; returns the HTTP status (or -1). ctx collects body and X-CE-Tag. */
static int
http_call(esp_http_client_method_t method, const char *url, const char *x_ce_tag,
          const char *post, size_t post_len, http_ctx_t *ctx)
{
    esp_http_client_config_t cfg = {
        .url = url, .method = method, .timeout_ms = HTTP_TIMEOUT_MS,
        .event_handler = on_http_event, .user_data = ctx, .disable_auto_redirect = true,
    };
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    if (c == NULL) {
        return -1;
    }
    ctx->len = 0;
    ctx->overflow = false;
    ctx->tag[0] = '\0';
    if (ctx->cap) ctx->body[0] = '\0';
    esp_http_client_set_header(c, "X-CE-Tag", x_ce_tag);
    if (post != NULL) {
        esp_http_client_set_header(c, "Content-Type", "application/json");
        esp_http_client_set_post_field(c, post, (int)post_len);
    }
    esp_err_t err = esp_http_client_perform(c);
    int status = err == ESP_OK ? esp_http_client_get_status_code(c) : -1;
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "%s failed: %s", url, esp_err_to_name(err));
    }
    esp_http_client_cleanup(c);
    return ctx->overflow ? -1 : status;
}

/* ---------- 1. revocation list ---------- */

static bool
sync_revocations(void)
{
    uint8_t raw[16];
    char nonce[33], tag[65], url[192];
    http_ctx_t ctx = {.cap = REVLIST_MAX};
    bool ok = false;
    ce_door_t *door = gatt_door_state();

    esp_fill_random(raw, sizeof raw);
    for (int i = 0; i < 16; i++) {
        sprintf(nonce + 2 * i, "%02x", raw[i]);
    }
    gatt_door_lock(true);
    int rc = ce_revreq_tag(door, nonce, tag);
    gatt_door_lock(false);
    if (rc != 0) {
        return false;
    }
    snprintf(url, sizeof url, "%s/api/v1/doors/%" PRIu32 "/revocations?nonce=%s", s_url, DOOR_BLE_ID, nonce);

    ctx.body = malloc(ctx.cap);
    if (ctx.body == NULL) {
        return false;
    }
    int status = http_call(HTTP_METHOD_GET, url, tag, NULL, 0, &ctx);
    if (status != 200) {
        ESP_LOGW(TAG, "revocation list: HTTP %d%s", status, ctx.overflow ? " (too large)" : "");
        goto out;
    }
    gatt_door_lock(true);
    ce_revlist_result_t r = ce_revlist_apply(door, ctx.body, ctx.len, ctx.tag, nonce);
    if (r == CE_REVLIST_OK) {
        bool saved = save_list(door);   /* persist before the offline clock is reset (contract) */
        if (saved) {
            s_last_sync_us = esp_timer_get_time();
        }
        ESP_LOGI(TAG, "revocation list v%" PRIu32 " accepted: %u users, offline_deny=%u, rssi>=%d",
                 door->revoked_version, (unsigned)door->revoked_count, (unsigned)door->offline_deny,
                 door->rssi_threshold_dbm);
        ok = saved;            /* not saved: retry soon, the door stays offline meanwhile */
    } else {
        ESP_LOGE(TAG, "revocation list REJECTED: reason %d (kept the old list)", (int)r);
    }
    gatt_door_lock(false);
out:
    free(ctx.body);
    return ok;
}

#if DOOR_SYNC_UPLOAD_LOGS
/* ---------- 2. log upload ---------- */

static const char *
reason_name(uint8_t r)
{
    static const char *names[] = {"OK", "BAD_FORMAT", "TOO_FAR", "WRONG_DOOR", "STALE_CHALLENGE",
                                  "BAD_SIGNATURE", "REVOKED", "REPLAYED", "RATE_LIMITED", "OFFLINE_NOT_ALLOWED"};
    return r < sizeof names / sizeof names[0] ? names[r] : "BAD_FORMAT";
}

/* Builds one LogBatch (contracts/offline-sync) from flash. Returns its length (0 = nothing to send). */
static size_t
build_batch(char *out, size_t cap, uint32_t *max_seq)
{
    uint32_t first, next, dropped, boot;
    access_log_rec_t rec;
    size_t n;
    int count = 0;

    access_log_stats(&first, &next, &dropped, &boot);
    n = (size_t)snprintf(out, cap, "{\"type\":\"log-batch\",\"doorId\":%" PRIu32 ",\"bootId\":%" PRIu32
                         ",\"uptimeMs\":%" PRIu64 ",\"records\":[",
                         DOOR_BLE_ID, boot, (uint64_t)(esp_timer_get_time() / 1000));
    *max_seq = 0;
    for (uint32_t seq = first; seq < next && count < BATCH_RECORDS; seq++) {
        if (access_log_read(seq, &rec) != ESP_OK) {
            continue;                                /* acked, dropped or torn: skip */
        }
        char user[12] = "null", cred[35] = "null", rssi[8] = "null";
        if (rec.flags & ACCESS_LOG_FLAG_USER) {
            snprintf(user, sizeof user, "%" PRIu32, rec.user_ble_id);
            cred[0] = '"';
            for (int i = 0; i < CE_NONCE_LEN; i++) {
                sprintf(cred + 1 + 2 * i, "%02x", rec.nonce[i]);
            }
            cred[33] = '"';
            cred[34] = '\0';
        }
        if (rec.flags & ACCESS_LOG_FLAG_RSSI) {
            snprintf(rssi, sizeof rssi, "%d", (int)rec.rssi);
        }
        int w = snprintf(out + n, cap - n,
                         "%s{\"seq\":%" PRIu32 ",\"bootId\":%" PRIu32 ",\"uptimeMs\":%" PRIu64
                         ",\"event\":\"%s\",\"reason\":\"%s\",\"userId\":%s,\"credentialId\":%s,"
                         "\"rssi\":%s,\"offline\":%s}",
                         count ? "," : "", rec.seq, rec.boot_id, rec.uptime_ms,
                         rec.reason == CE_OK ? "GRANTED" : "DENIED", reason_name(rec.reason),
                         user, cred, rssi, (rec.flags & ACCESS_LOG_FLAG_OFFLINE) ? "true" : "false");
        if (w < 0 || (size_t)w >= cap - n - 3) {
            break;                                   /* full: the rest goes in the next batch */
        }
        n += (size_t)w;
        *max_seq = rec.seq;
        count++;
    }
    if (count == 0) {
        return 0;
    }
    n += (size_t)snprintf(out + n, cap - n, "]}");
    return n;
}

/* Reads "ackUpTo" from the backend's LogBatchAck. */
static bool
parse_ack(const char *body, uint32_t *ack)
{
    const char *p = strstr(body, "\"ackUpTo\"");
    if (p == NULL || (p = strchr(p, ':')) == NULL) {
        return false;
    }
    char *end;
    unsigned long v = strtoul(p + 1, &end, 10);
    if (end == p + 1 || v > UINT32_MAX) {
        return false;
    }
    *ack = (uint32_t)v;
    return true;
}

/* Returns the number of records still queued after this run, or -1 on failure. */
static int
upload_logs(void)
{
    char url[160], tag[65];
    char ack_body[ACK_MAX];
    http_ctx_t ctx = {.body = ack_body, .cap = sizeof ack_body};
    char *batch = malloc(BATCH_MAX);
    int result = -1;
    ce_door_t *door = gatt_door_state();

    if (batch == NULL) {
        return -1;
    }
    snprintf(url, sizeof url, "%s/api/v1/doors/%" PRIu32 "/logs", s_url, DOOR_BLE_ID);
    for (int round = 0; round < MAX_BATCHES_PER_RUN; round++) {
        uint32_t max_seq, ack, first, next;
        size_t len = build_batch(batch, BATCH_MAX, &max_seq);
        if (len == 0) {
            result = 0;
            break;
        }
        gatt_door_lock(true);
        int rc = ce_logbatch_tag(door, (const uint8_t *)batch, len, tag);
        gatt_door_lock(false);
        if (rc != 0) {
            break;
        }
        int status = http_call(HTTP_METHOD_POST, url, tag, batch, len, &ctx);
        if (status != 200 || !parse_ack(ack_body, &ack)) {
            ESP_LOGW(TAG, "log upload: HTTP %d, records kept", status);
            break;
        }
        gatt_door_lock(true);
        bool valid = ce_logack_verify(door, (const uint8_t *)batch, len, ack, ctx.tag) == 1;
        gatt_door_lock(false);
        if (!valid || ack > max_seq) {
            /* OQ-13: an unsigned, forged or replayed ack must never delete records. */
            ESP_LOGE(TAG, "log upload: ack %" PRIu32 " NOT verified (max seq %" PRIu32 "), records kept",
                     ack, max_seq);
            break;
        }
        if (access_log_ack(ack) != ESP_OK) {
            break;
        }
        access_log_stats(&first, &next, NULL, NULL);
        ESP_LOGI(TAG, "uploaded up to seq %" PRIu32 " (%s), %" PRIu32 " left", ack, ack_body, next - first);
        result = (int)(next - first);
        if (result == 0) {
            break;
        }
    }
    free(batch);
    return result;
}

#endif /* DOOR_SYNC_UPLOAD_LOGS */

/* ---------- Wi-Fi and task ---------- */

static void
on_wifi_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        xEventGroupClearBits(s_wifi, WIFI_UP_BIT);
        ESP_LOGW(TAG, "Wi-Fi disconnected, retrying");
        esp_wifi_connect();
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = data;
        ESP_LOGI(TAG, "Wi-Fi up, ip " IPSTR, IP2STR(&e->ip_info.ip));
        xEventGroupSetBits(s_wifi, WIFI_UP_BIT);
    }
}

static void
sync_task(void *arg)
{
    for (;;) {
        xEventGroupWaitBits(s_wifi, WIFI_UP_BIT, pdFALSE, pdTRUE, portMAX_DELAY);
        if (s_ble_busy) {
            vTaskDelay(pdMS_TO_TICKS(1000));          /* never during an unlock */
            continue;
        }
        bool ok = sync_revocations();
#if DOOR_SYNC_UPLOAD_LOGS
        if (ok && !s_ble_busy) {
            ok = upload_logs() >= 0;
        }
#endif
        vTaskDelay(pdMS_TO_TICKS(ok ? SYNC_PERIOD_MS : RETRY_PERIOD_MS));
    }
}

static bool
load_net_config(void)
{
    nvs_handle_t h;
    size_t a = sizeof s_ssid, b = sizeof s_pass, c = sizeof s_url;
    esp_err_t err = nvs_open("net", NVS_READONLY, &h);
    if (err != ESP_OK) {
        return false;
    }
    err = nvs_get_str(h, "wifi_ssid", s_ssid, &a);
    if (err == ESP_OK) err = nvs_get_str(h, "backend_url", s_url, &c);
    if (err == ESP_OK && nvs_get_str(h, "wifi_pass", s_pass, &b) != ESP_OK) {
        s_pass[0] = '\0';                              /* open network */
    }
    nvs_close(h);
    size_t ul = strlen(s_url);
    while (ul > 0 && s_url[ul - 1] == '/') {
        s_url[--ul] = '\0';
    }
    return err == ESP_OK && s_ssid[0] != '\0' && ul > 0;
}

void
door_sync_start(void)
{
    if (!door_cfg()->provisioned) {
        ESP_LOGW(TAG, "door not provisioned: Wi-Fi sync disabled");
        return;
    }
    if (!load_net_config()) {
        ESP_LOGW(TAG, "Wi-Fi sync disabled: no wifi_ssid / backend_url in NVS namespace \"net\" (door works offline)");
        return;
    }
    if (strncmp(s_url, "http://", 7) != 0) {
        /* No CA bundle in this firmware: https:// would always fail. The CE MACs protect the messages. */
        ESP_LOGW(TAG, "Wi-Fi sync disabled: backend_url must start with http:// (door works offline)");
        return;
    }
    /* Any failure here only disables sync: the door keeps working offline, it never reboots. */
    s_wifi = xEventGroupCreate();
    if (s_wifi == NULL) {
        ESP_LOGE(TAG, "Wi-Fi sync disabled: no memory for event group");
        return;
    }
    esp_err_t err = esp_netif_init();
    if (err == ESP_OK) {
        err = esp_event_loop_create_default();
        if (err == ESP_ERR_INVALID_STATE) err = ESP_OK;          /* already created */
    }
    if (err == ESP_OK && esp_netif_create_default_wifi_sta() == NULL) err = ESP_FAIL;
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    if (err == ESP_OK) err = esp_wifi_init(&init);
    if (err == ESP_OK) err = esp_wifi_set_storage(WIFI_STORAGE_RAM);   /* password stays only in our "net" entry */
    if (err == ESP_OK) err = esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_wifi_event, NULL);
    if (err == ESP_OK) err = esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_wifi_event, NULL);

    wifi_config_t wc = {0};
    strncpy((char *)wc.sta.ssid, s_ssid, sizeof wc.sta.ssid);
    strncpy((char *)wc.sta.password, s_pass, sizeof wc.sta.password);
    wc.sta.threshold.authmode = s_pass[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
    if (err == ESP_OK) err = esp_wifi_set_mode(WIFI_MODE_STA);
    if (err == ESP_OK) err = esp_wifi_set_config(WIFI_IF_STA, &wc);
    if (err == ESP_OK) err = esp_wifi_start();
    memset(s_pass, 0, sizeof s_pass);
    memset(&wc, 0, sizeof wc);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Wi-Fi sync disabled: Wi-Fi start failed (%s); door works offline", esp_err_to_name(err));
        return;
    }

    if (xTaskCreate(sync_task, "door_sync", 6144, NULL, 4, NULL) != pdPASS) {
        ESP_LOGE(TAG, "Wi-Fi sync disabled: task not created");
        return;
    }
    ESP_LOGI(TAG, "Wi-Fi sync to %s every %u s (SSID \"%s\"), log upload %s", s_url, SYNC_PERIOD_MS / 1000, s_ssid,
             DOOR_SYNC_UPLOAD_LOGS ? "on" : "off (#87)");
}
