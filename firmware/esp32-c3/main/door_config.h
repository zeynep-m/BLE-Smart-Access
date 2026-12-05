#pragma once
#include <stdbool.h>
#include <stdint.h>
/* Door identity and key, provisioned into NVS namespace "door" (EEE). Never log the key. */
#define DOOR_KEY_LEN 32
typedef struct {
    bool provisioned;
    uint32_t door_ble_id;
    uint32_t device_ref;
    uint8_t door_key[DOOR_KEY_LEN];
} door_config_t;
bool door_config_load(void);
const door_config_t *door_cfg(void);
