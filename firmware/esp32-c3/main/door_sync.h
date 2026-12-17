/*
 * Door <-> backend sync over Wi-Fi (contracts/offline-sync, EEE door transport decision in PR #15).
 *
 *   GET  {backend}/api/v1/doors/{bleId}/revocations?nonce=<32 hex>   X-CE-Tag = ce_revreq_tag()
 *        answer: signed revocation list, applied with ce_revlist_apply() (MAC, door, nonce, version)
 *   POST {backend}/api/v1/doors/{bleId}/logs                         X-CE-Tag = ce_logbatch_tag()
 *        answer: {"accepted","duplicates","ackUpTo"} + X-CE-Tag, checked with ce_logack_verify();
 *        records are deleted from flash only for a valid ack of the batch that was sent (OQ-13).
 *        OFF for now (DOOR_SYNC_UPLOAD_LOGS 0) until ACTUATION_PENDING / ACTUATION_FAILED (#87) are agreed.
 *
 * Configuration in NVS namespace "net" (provision/door.csv, never in Git):
 *   wifi_ssid, wifi_pass, backend_url (e.g. http://192.168.1.20:3000). backend_url must be http://:
 *   the firmware has no CA bundle for https://; the messages are protected by the CE MACs, not by TLS.
 * Without it the door keeps working offline and logs "Wi-Fi sync disabled".
 *
 * Sync never runs while a phone is connected over BLE (EEE rule), so an unlock is never slowed down.
 */
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "ce_verify.h"

/* Restore the last accepted revocation list (ids and version) from flash. Call after ce_door_init(), before
 * the first unlock, with the door lock free. The door policy (offline mode, RSSI threshold) is not restored:
 * it comes from the first accepted sync after boot. A list that exists but cannot be read makes the door
 * refuse every credential until the next accepted sync (a corrupted file must never un-revoke anyone). */
void door_sync_restore(ce_door_t *door);

/* Start Wi-Fi and the sync task. Call once after gatt_svr_init(). Safe to call when not configured. */
void door_sync_start(void);

/* Milliseconds since the last accepted revocation list, or CE_SYNC_NEVER: pass to ce_verify(). */
uint32_t door_sync_age_ms(void);

/* BLE connection opened / closed (from the GAP event handler): sync waits while connected. */
void door_sync_ble_connected(bool connected);
