#include <inttypes.h>
#include <string.h>
#include "door_config.h"
#include "esp_log.h"
#include "nvs.h"
static const char *TAG = "DOOR_CFG";
static door_config_t s_cfg;
const door_config_t *door_cfg(void) { return &s_cfg; }
bool door_config_load(void)
{
    nvs_handle_t h;
    size_t key_len = DOOR_KEY_LEN;
    esp_err_t err;
    memset(&s_cfg, 0, sizeof s_cfg);
    err = nvs_open("door", NVS_READONLY, &h);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "NOT PROVISIONED: NVS namespace 'door' missing (%s)", esp_err_to_name(err));
        return false;
    }
    err = nvs_get_u32(h, "door_ble_id", &s_cfg.door_ble_id);
    if (err == ESP_OK) err = nvs_get_u32(h, "device_ref", &s_cfg.device_ref);
    if (err == ESP_OK) err = nvs_get_blob(h, "door_key", s_cfg.door_key, &key_len);
    nvs_close(h);
    if (err != ESP_OK || key_len != DOOR_KEY_LEN || s_cfg.door_ble_id == 0 || s_cfg.device_ref == 0) {
        ESP_LOGE(TAG, "NOT PROVISIONED: incomplete door config (%s)", esp_err_to_name(err));
        memset(&s_cfg, 0, sizeof s_cfg);
        return false;
    }
    s_cfg.provisioned = true;
    ESP_LOGI(TAG, "provisioned: door_ble_id=%" PRIu32 " device_ref=%" PRIu32 " (door key loaded, not shown)",
             s_cfg.door_ble_id, s_cfg.device_ref);
    return true;
}
