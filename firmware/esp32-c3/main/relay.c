/* See relay.h. */
#include "relay.h"
#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_timer.h"

static const char *TAG = "RELAY";
#define RELAY_OFF_LEVEL (!RELAY_ACTIVE_LEVEL)

static esp_timer_handle_t s_relay_off_timer;

void
relay_init(void)
{
    const gpio_config_t cfg = {
        .pin_bit_mask = 1ULL << RELAY_GPIO,
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };

    gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL);
    gpio_config(&cfg);
    gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL);
    ESP_LOGI(TAG, "relay on GPIO%d, off level %d", RELAY_GPIO, RELAY_OFF_LEVEL);
}

static void
relay_off_cb(void *arg)
{
    gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL);
    ESP_LOGI(TAG, "relay OFF");
}

esp_err_t
relay_unlock_async(uint32_t ms)
{
    esp_err_t err;

    if (s_relay_off_timer == NULL) {
        const esp_timer_create_args_t args = { .callback = relay_off_cb, .name = "relay_off" };
        err = esp_timer_create(&args, &s_relay_off_timer);
        if (err != ESP_OK) {
            s_relay_off_timer = NULL;
            ESP_LOGE(TAG, "off timer create failed (%s): relay stays off", esp_err_to_name(err));
            return err;
        }
    }
    esp_timer_stop(s_relay_off_timer); /* a pulse in progress is restarted; not running is fine */

    /* 1. Arm the off timer. 2. Only then switch on. */
    err = esp_timer_start_once(s_relay_off_timer, (uint64_t)ms * 1000);
    if (err != ESP_OK) {
        gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL);
        ESP_LOGE(TAG, "off timer start failed (%s): relay stays off", esp_err_to_name(err));
        return err;
    }
    err = gpio_set_level(RELAY_GPIO, RELAY_ACTIVE_LEVEL);
    if (err != ESP_OK) {
        esp_timer_stop(s_relay_off_timer);
        gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL);
        ESP_LOGE(TAG, "GPIO set failed (%s): relay off", esp_err_to_name(err));
        return err;
    }
    ESP_LOGI(TAG, "relay ON for %u ms", (unsigned)ms);
    return ESP_OK;
}
