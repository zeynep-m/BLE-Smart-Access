/* See relay.h. */
#include "relay.h"
#include <stdbool.h>
#include <stddef.h>
#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

static const char *TAG = "RELAY";
#define RELAY_OFF_LEVEL (!RELAY_ACTIVE_LEVEL)

static esp_timer_handle_t s_relay_off_timer;
static SemaphoreHandle_t s_relay_lock;
static int64_t s_relay_deadline;
static bool s_ready;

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

    s_relay_lock = xSemaphoreCreateMutex();
    if (s_relay_lock == NULL || gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL) != ESP_OK ||
        gpio_config(&cfg) != ESP_OK || gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL) != ESP_OK) {
        ESP_LOGE(TAG, "relay initialization failed");
        return;
    }
    s_ready = true;
    ESP_LOGI(TAG, "relay on GPIO%d, off level %d", RELAY_GPIO, RELAY_OFF_LEVEL);
}

static void
relay_off_cb(void *arg)
{
    xSemaphoreTake(s_relay_lock, portMAX_DELAY);
    if (esp_timer_get_time() >= s_relay_deadline) {
        esp_err_t err = gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL);
        if (err != ESP_OK) {
            s_ready = false;
            ESP_LOGE(TAG, "relay OFF failed (%s)", esp_err_to_name(err));
        } else {
            ESP_LOGI(TAG, "relay OFF");
        }
    }
    xSemaphoreGive(s_relay_lock);
}

esp_err_t
relay_unlock_async(uint32_t ms)
{
    esp_err_t err;

    if (s_relay_lock == NULL || ms == 0) {
        return ESP_ERR_INVALID_STATE;
    }
    xSemaphoreTake(s_relay_lock, portMAX_DELAY);
    if (!s_ready) {
        err = ESP_ERR_INVALID_STATE;
        goto out;
    }
    if (s_relay_off_timer == NULL) {
        const esp_timer_create_args_t args = { .callback = relay_off_cb, .name = "relay_off" };
        err = esp_timer_create(&args, &s_relay_off_timer);
        if (err != ESP_OK) {
            s_relay_off_timer = NULL;
            ESP_LOGE(TAG, "off timer create failed (%s): relay stays off", esp_err_to_name(err));
            goto out;
        }
    }
    err = esp_timer_stop(s_relay_off_timer);
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        s_ready = false;
        if (gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL) != ESP_OK) {
            ESP_LOGE(TAG, "relay OFF failed after timer stop failure");
        }
        ESP_LOGE(TAG, "off timer stop failed (%s)", esp_err_to_name(err));
        goto out;
    }

    /* 1. Arm the off timer. 2. Only then switch on. */
    s_relay_deadline = esp_timer_get_time() + (int64_t)ms * 1000;
    err = esp_timer_start_once(s_relay_off_timer, (uint64_t)ms * 1000);
    if (err != ESP_OK) {
        if (gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL) != ESP_OK) {
            s_ready = false;
            ESP_LOGE(TAG, "relay OFF failed after timer start failure");
        }
        ESP_LOGE(TAG, "off timer start failed (%s)", esp_err_to_name(err));
        goto out;
    }
    err = gpio_set_level(RELAY_GPIO, RELAY_ACTIVE_LEVEL);
    if (err != ESP_OK) {
        s_ready = false;
        if (gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL) != ESP_OK) {
            ESP_LOGE(TAG, "relay OFF failed after GPIO error");
        }
        ESP_LOGE(TAG, "relay ON failed (%s)", esp_err_to_name(err));
        goto out;
    }
    ESP_LOGI(TAG, "relay ON for %u ms", (unsigned)ms);
out:
    xSemaphoreGive(s_relay_lock);
    return err;
}
