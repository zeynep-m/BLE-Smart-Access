# ce_verify: door-side credential verification (ESP-IDF component)

Owner: Computer Engineering (Süleyman). Integration into the firmware: EEE. Format: [contracts/credentials](../../../../contracts/credentials/README.md).

Portable C11, no heap, no clock, about 2.7 KB of static state. Drop this folder into the firmware project's `components/` directory; ESP-IDF picks it up and uses mbedTLS for HMAC-SHA256 (hardware-accelerated SHA on the ESP32-C3).

## Use from the firmware

```c
static ce_door_t door;
ce_door_init(&door, DOOR_BLE_ID /* u32 */, door_key_from_nvs, -70 /* CE-T12 */, offline_deny, 10 * 60 * 1000);

/* every 20 s from a timer, and once at boot */
uint8_t fresh[CE_CHALLENGE_LEN]; esp_fill_random(fresh, sizeof fresh);
ce_rotate_challenge(&door, fresh);          /* advertise ce_current_challenge(&door) */

/* after a verified revocation-list sync (MAC + version checked by the caller) */
ce_set_revoked(&door, version, user_ble_ids_sorted_u32, count);
ce_set_config(&door, rssi_threshold_from_list, offline_deny_from_list);   /* optional `config` of the signed list */

/* every revocation-list fetch: GET /api/v1/doors/<bleId>/revocations?nonce=<hex>, header X-CE-Tag */
char tag[65]; ce_revreq_tag(&door, nonce_hex, tag);

/* after POST /api/v1/doors/<bleId>/logs: delete records only for a signed ack of that batch */
if (ce_logack_verify(&door, batch, batch_len, ack_up_to, x_ce_tag) && ack_up_to <= highest_seq_sent) { /* drop up to ack_up_to */ }

/* when the phone writes a credential */
ce_ids_t ids;
ce_reason_t r = ce_verify(&door, cred, cred_len, measured_rssi, ms_since_last_sync_or_CE_SYNC_NEVER, &ids);
/* write the log record to flash first, then answer over BLE, then drive the relay if r == CE_OK */
```

## Host test (PC)

```sh
make -C firmware/esp32-c3/host_test     # needs cc and OpenSSL libcrypto; on Windows use WSL
```

The expected results come from the Python reference (`services/security/tools/gen_test_vectors.py`); the C core must agree with it at every step.
