/*
 * Licensed to the Apache Software Foundation (ASF) under one
 * or more contributor license agreements.  See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership.  The ASF licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License.  You may obtain a copy of the License at
 *
 *  http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 *
 * Modified for the BLE Smart Access door firmware (EEE).
 */

#ifndef H_BLEPRPH_
#define H_BLEPRPH_

#include <stdbool.h>
#include "nimble/ble.h"
#include "host/ble_uuid.h"
#include "modlog/modlog.h"
#include "esp_peripheral.h"
#ifdef __cplusplus
extern "C" {
#endif

struct ble_hs_cfg;
struct ble_gatt_register_ctxt;

/*
 * Door identifiers (BLE contract SW-T5).
 * Read from NVS namespace "door" at boot (door_config.c,
 * provision/door.csv.example). No identifiers or keys are compiled in.
 */
#include "door_config.h"
#define DOOR_DEVICE_REF   (door_cfg()->device_ref)
#define DOOR_BLE_ID       (door_cfg()->door_ble_id)

/* Kept so the unchanged example code in main.c still compiles. */
#define GATT_SVR_SVC_ALERT_UUID               0x1811

/* Door access service UUID 7f2a0000-7b4e-4c1a-9d8f-000000000001 (for advertising). */
extern const ble_uuid128_t door_svc_uuid;

void gatt_svr_register_cb(struct ble_gatt_register_ctxt *ctxt, void *arg);
int gatt_svr_init(void);

#include "ce_verify.h"
/* Door state shared with door_sync.c (ce_door_t is not thread-safe: hold the lock around every use). */
ce_door_t *gatt_door_state(void);
void gatt_door_lock(bool take);

#ifdef __cplusplus
}
#endif

#endif
