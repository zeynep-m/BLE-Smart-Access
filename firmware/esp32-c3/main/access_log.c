/*
 * Door access log (EEE-T10). See access_log.h.
 *
 * Storage:
 *  - default "nvs" partition, namespace "alog": boot (boot_id) and next (next seq).
 *    Kept next to the door key on purpose: seq only restarts when the door is
 *    re-provisioned, which the contract already treats as a new door_devices row.
 *  - "logs" partition, namespace "alog": first (oldest stored seq), drop (records
 *    dropped because the queue was full) and the records, key "r<seq % capacity>".
 *    A slot whose stored seq differs from the one asked for counts as missing, so an
 *    interrupted write can never be read back as the wrong record. NVS itself
 *    discards a torn entry at boot (CRC).
 *  - Order of writes: next seq is committed before the record that uses it.
 *  - Queue full: the oldest record is overwritten and counted in "drop".
 *  - A counter that cannot be read (any NVS error other than "not found") stops the log:
 *    init fails and every unlock is refused, so a read error can never restart seq at 1.
 *    The same happens if the seq counter is missing while the log partition still holds
 *    records (the counter was lost, not fresh).
 */
#include <inttypes.h>
#include <stdio.h>
#include <string.h>
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "sdkconfig.h"
#include "access_log.h"

#define LOG_PARTITION "logs"
#define LOG_NAMESPACE "alog"
#ifndef ACCESS_LOG_CAPACITY
#define ACCESS_LOG_CAPACITY 1000u
#endif

static const char *TAG = "ACCESS_LOG";
static nvs_handle_t s_meta, s_rec;
static SemaphoreHandle_t s_lock;
static bool s_ready;
static uint32_t s_boot_id, s_next, s_first, s_dropped;

static void
slot_key(uint32_t seq, char key[12])
{
    snprintf(key, 12, "r%" PRIu32, seq % ACCESS_LOG_CAPACITY);
}

/* ESP_OK with the value, or dflt if the key does not exist yet (fresh store).
 * Any other NVS error is returned: the caller must not treat it as "missing". */
static esp_err_t
read_u32(nvs_handle_t h, const char *k, uint32_t dflt, uint32_t *out, bool *found)
{
    esp_err_t err = nvs_get_u32(h, k, out);

    if (found != NULL) {
        *found = (err == ESP_OK);
    }
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        *out = dflt;
        return ESP_OK;
    }
    return err;
}

static esp_err_t
open_records(void)
{
#ifdef CONFIG_NVS_ENCRYPTION
    /* EEE-T13: the log holds user ids and credential nonces, so it is encrypted with the same
     * HMAC-derived keys as the default "nvs" partition (nvs_flash_init() only covers "nvs"). */
    nvs_sec_cfg_t cfg;
    esp_err_t err = nvs_flash_read_security_cfg_v2(nvs_flash_get_default_security_scheme(), &cfg);

    if (err == ESP_OK) {
        err = nvs_flash_secure_init_partition(LOG_PARTITION, &cfg);
    }
    memset(&cfg, 0, sizeof cfg);
#else
    esp_err_t err = nvs_flash_init_partition(LOG_PARTITION);
#endif

    if (err == ESP_OK) {
        err = nvs_open_from_partition(LOG_PARTITION, LOG_NAMESPACE, NVS_READWRITE, &s_rec);
    }
    return err;
}

esp_err_t
access_log_init(void)
{
    esp_err_t err;

    s_lock = xSemaphoreCreateMutex();
    if (s_lock == NULL) {
        return ESP_ERR_NO_MEM;
    }
    err = nvs_open(LOG_NAMESPACE, NVS_READWRITE, &s_meta);
    if (err == ESP_OK) {
        err = open_records();
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "init failed (%s): unlocks will be refused", esp_err_to_name(err));
        return err;
    }

    uint32_t boot = 0;
    bool next_found = false, first_found = false;

    err = read_u32(s_meta, "boot", 0, &boot, NULL);
    if (err == ESP_OK) {
        err = read_u32(s_meta, "next", 1, &s_next, &next_found);
    }
    if (err == ESP_OK) {
        err = read_u32(s_rec, "first", 0, &s_first, &first_found);
    }
    if (err == ESP_OK) {
        err = read_u32(s_rec, "drop", 0, &s_dropped, NULL);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "counter read failed (%s): unlocks will be refused", esp_err_to_name(err));
        return err;
    }
    if (!next_found && first_found) {
        ESP_LOGE(TAG, "seq counter missing but records exist: unlocks will be refused");
        return ESP_ERR_INVALID_STATE;
    }
    if (!first_found) {
        s_first = s_next; /* fresh or erased log partition: empty queue, seq continues */
    }
    s_boot_id = boot + 1;
    err = nvs_set_u32(s_meta, "boot", s_boot_id);
    if (err == ESP_OK) {
        err = nvs_commit(s_meta);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "boot_id write failed (%s): unlocks will be refused", esp_err_to_name(err));
        return err;
    }

    if (s_first > s_next) {
        s_first = s_next;
    }
    if (s_next - s_first > ACCESS_LOG_CAPACITY) {
        s_first = s_next - ACCESS_LOG_CAPACITY;
    }
    s_ready = true;
    ESP_LOGI(TAG, "ready: boot_id=%" PRIu32 " stored=%" PRIu32 " next_seq=%" PRIu32
             " dropped=%" PRIu32 " capacity=%u",
             s_boot_id, s_next - s_first, s_next, s_dropped, (unsigned)ACCESS_LOG_CAPACITY);
    return ESP_OK;
}

esp_err_t
access_log_append(ce_reason_t reason, const ce_ids_t *ids, int8_t rssi, bool rssi_valid, uint32_t *seq_out)
{
    access_log_rec_t rec;
    char key[12];
    esp_err_t err;

    if (!s_ready) {
        return ESP_ERR_INVALID_STATE;
    }
    memset(&rec, 0, sizeof rec);
    rec.version = ACCESS_LOG_REC_VERSION;
    rec.boot_id = s_boot_id;
    rec.uptime_ms = (uint64_t)(esp_timer_get_time() / 1000);
    rec.reason = (uint8_t)reason;
    if (reason == CE_OK) {
        rec.flags |= ACCESS_LOG_FLAG_ACTUATION_PENDING;
    }
    if (rssi_valid) {
        rec.rssi = rssi;
        rec.flags |= ACCESS_LOG_FLAG_RSSI;
    }
    if (ids != NULL) {
        if (ids->offline) {
            rec.flags |= ACCESS_LOG_FLAG_OFFLINE;
        }
        if (ids->authentic) {
            rec.flags |= ACCESS_LOG_FLAG_USER;
            rec.user_ble_id = ids->user_ble_id;
            memcpy(rec.nonce, ids->nonce, CE_NONCE_LEN);
        }
    }

    xSemaphoreTake(s_lock, portMAX_DELAY);
    rec.seq = s_next;

    /* 1. Persist the next seq first: this seq is never handed out again. */
    err = nvs_set_u32(s_meta, "next", s_next + 1);
    if (err == ESP_OK) {
        err = nvs_commit(s_meta);
    }
    if (err != ESP_OK) {
        goto out;
    }
    s_next++;

    /* 2. Queue full: the slot about to be written holds the oldest record. */
    if (s_next - s_first > ACCESS_LOG_CAPACITY) {
        s_dropped += (s_next - s_first) - ACCESS_LOG_CAPACITY;
        s_first = s_next - ACCESS_LOG_CAPACITY;
    }

    /* 3. The record, then the queue pointers, in one commit. */
    slot_key(rec.seq, key);
    err = nvs_set_blob(s_rec, key, &rec, sizeof rec);
    if (err == ESP_OK) {
        err = nvs_set_u32(s_rec, "first", s_first);
    }
    if (err == ESP_OK) {
        err = nvs_set_u32(s_rec, "drop", s_dropped);
    }
    if (err == ESP_OK) {
        err = nvs_commit(s_rec);
    }
out:
    xSemaphoreGive(s_lock);
    if (err == ESP_OK) {
        if (seq_out != NULL) *seq_out = rec.seq;
        ESP_LOGI(TAG, "seq=%" PRIu32 " written (stored=%" PRIu32 " dropped=%" PRIu32 ")",
                 rec.seq, s_next - s_first, s_dropped);
    } else {
        ESP_LOGE(TAG, "write failed: %s", esp_err_to_name(err));
    }
    return err;
}

esp_err_t
access_log_finish_grant(uint32_t seq, bool actuated)
{
    access_log_rec_t rec;
    size_t len = sizeof rec;
    char key[12];
    esp_err_t err;

    if (!s_ready) return ESP_ERR_INVALID_STATE;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    slot_key(seq, key);
    err = nvs_get_blob(s_rec, key, &rec, &len);
    if (err == ESP_OK && (len != sizeof rec || rec.version != ACCESS_LOG_REC_VERSION ||
                          rec.seq != seq || rec.reason != CE_OK ||
                          !(rec.flags & ACCESS_LOG_FLAG_ACTUATION_PENDING))) {
        err = ESP_ERR_INVALID_STATE;
    }
    if (err == ESP_OK) {
        rec.flags &= (uint8_t)~ACCESS_LOG_FLAG_ACTUATION_PENDING;
        if (!actuated) rec.flags |= ACCESS_LOG_FLAG_ACTUATION_FAILED;
        err = nvs_set_blob(s_rec, key, &rec, sizeof rec);
    }
    if (err == ESP_OK) err = nvs_commit(s_rec);
    xSemaphoreGive(s_lock);
    if (err != ESP_OK) ESP_LOGE(TAG, "actuation outcome write failed: %s", esp_err_to_name(err));
    return err;
}

esp_err_t
access_log_read(uint32_t seq, access_log_rec_t *out)
{
    size_t len = sizeof *out;
    char key[12];
    esp_err_t err;

    if (!s_ready) {
        return ESP_ERR_INVALID_STATE;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (seq < s_first || seq >= s_next) {
        err = ESP_ERR_NOT_FOUND;
    } else {
        slot_key(seq, key);
        err = nvs_get_blob(s_rec, key, out, &len);
        if (err == ESP_ERR_NVS_NOT_FOUND ||
            (err == ESP_OK && (len != sizeof *out || out->version != ACCESS_LOG_REC_VERSION ||
                               out->seq != seq))) {
            err = ESP_ERR_NOT_FOUND;
        }
    }
    xSemaphoreGive(s_lock);
    return err;
}

esp_err_t
access_log_ack(uint32_t ack_up_to)
{
    char key[12];
    esp_err_t err = ESP_OK;

    if (!s_ready) {
        return ESP_ERR_INVALID_STATE;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (ack_up_to >= s_next) {
        ack_up_to = s_next - 1; /* never past what the door has written */
    }
    if (ack_up_to >= s_first) {
        for (uint32_t seq = s_first; seq <= ack_up_to; seq++) {
            slot_key(seq, key);
            nvs_erase_key(s_rec, key); /* NOT_FOUND is fine: missing record */
        }
        s_first = ack_up_to + 1;
        err = nvs_set_u32(s_rec, "first", s_first);
        if (err == ESP_OK) {
            err = nvs_commit(s_rec);
        }
    }
    xSemaphoreGive(s_lock);
    return err;
}

void
access_log_stats(uint32_t *first_seq, uint32_t *next_seq, uint32_t *dropped, uint32_t *boot_id)
{
    if (s_lock != NULL) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
    }
    if (first_seq) *first_seq = s_first;
    if (next_seq) *next_seq = s_next;
    if (dropped) *dropped = s_dropped;
    if (boot_id) *boot_id = s_boot_id;
    if (s_lock != NULL) {
        xSemaphoreGive(s_lock);
    }
}
