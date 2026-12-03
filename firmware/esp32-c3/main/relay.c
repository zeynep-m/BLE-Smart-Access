#include "relay.h"
#include "driver/gpio.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
static const char *TAG = "RELAY";
#define RELAY_OFF_LEVEL (!RELAY_ACTIVE_LEVEL)
void relay_init(void)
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
void relay_pulse_ms(uint32_t ms)
{
    gpio_set_level(RELAY_GPIO, RELAY_ACTIVE_LEVEL);
    vTaskDelay(pdMS_TO_TICKS(ms));
    gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL);
}
void relay_selftest(void)
{
    ESP_LOGW(TAG, "SELFTEST: relay should be OFF for 5 s");
    vTaskDelay(pdMS_TO_TICKS(5000));
    for (int i = 1; i <= 3; i++) {
        ESP_LOGW(TAG, "SELFTEST: pulse %d, relay ON for 1 s", i);
        relay_pulse_ms(1000);
        ESP_LOGW(TAG, "SELFTEST: relay OFF");
        vTaskDelay(pdMS_TO_TICKS(2000));
    }
    ESP_LOGW(TAG, "SELFTEST: done");
}

/* Non-blocking unlock pulse (EEE-T9): relay on now, off by a one-shot timer. */
#include "esp_timer.h"
static esp_timer_handle_t s_relay_off_timer;

static void relay_off_cb(void *arg)
{
    gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL);
    ESP_LOGI(TAG, "relay OFF");
}

void relay_unlock_async(uint32_t ms)
{
    if (s_relay_off_timer == NULL) {
        const esp_timer_create_args_t args = { .callback = relay_off_cb, .name = "relay_off" };
        if (esp_timer_create(&args, &s_relay_off_timer) != ESP_OK) {
            return; /* never turn the relay on without a working off timer */
        }
    }
    esp_timer_stop(s_relay_off_timer);
    gpio_set_level(RELAY_GPIO, RELAY_ACTIVE_LEVEL);
    ESP_LOGI(TAG, "relay ON for %u ms", (unsigned)ms);
    esp_timer_start_once(s_relay_off_timer, (uint64_t)ms * 1000);
}
