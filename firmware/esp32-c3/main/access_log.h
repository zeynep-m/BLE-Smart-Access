/*
 * Door access log (EEE-T10), contracts/offline-sync/README.md "Door-side storage rules".
 * Records are fixed-size binary structs in the "logs" NVS partition; they are turned
 * into the LogRecord JSON only when a batch is uploaded (Wi-Fi sync).
 */
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#include "ce_verify.h"

#define ACCESS_LOG_REC_VERSION   1
#define ACCESS_LOG_FLAG_OFFLINE  0x01   /* event must be flagged for review */
#define ACCESS_LOG_FLAG_USER     0x02   /* user_ble_id and nonce valid (signature verified) */
#define ACCESS_LOG_FLAG_RSSI     0x04   /* rssi valid */
#define ACCESS_LOG_FLAG_ACTUATION_PENDING 0x08 /* outcome unknown until finalized */
#define ACCESS_LOG_FLAG_ACTUATION_FAILED  0x10 /* relay reported failure; outcome not confirmed */

typedef struct __attribute__((packed)) {
    uint8_t  version;
    uint32_t seq;                  /* per device, from 1, never reused */
    uint32_t boot_id;
    uint64_t uptime_ms;
    uint8_t  reason;               /* ce_reason_t: CE_OK is a grant only when neither actuation flag is set */
    uint8_t  flags;
    int8_t   rssi;
    uint32_t user_ble_id;
    uint8_t  nonce[CE_NONCE_LEN];  /* hex of it = API credentialId */
} access_log_rec_t;

/* Call once at boot, after nvs_flash_init(). Increments boot_id. */
esp_err_t access_log_init(void);

/* Write one record before actuation. CE_OK remains pending until finalized.
 * ids may be NULL (request rejected before verification). */
esp_err_t access_log_append(ce_reason_t reason, const ce_ids_t *ids, int8_t rssi, bool rssi_valid, uint32_t *seq_out);

/* Finish a pending CE_OK record after the relay attempt. Pending records have an unknown outcome. */
esp_err_t access_log_finish_grant(uint32_t seq, bool actuated);

/* Read the record with this seq: ESP_ERR_NOT_FOUND if it was acked, dropped or never written. */
esp_err_t access_log_read(uint32_t seq, access_log_rec_t *out);

/* Backend acknowledged every record up to and including ack_up_to: delete them. */
esp_err_t access_log_ack(uint32_t ack_up_to);

/* Stored records are first_seq .. next_seq-1 (some may be missing). */
void access_log_stats(uint32_t *first_seq, uint32_t *next_seq, uint32_t *dropped, uint32_t *boot_id);
