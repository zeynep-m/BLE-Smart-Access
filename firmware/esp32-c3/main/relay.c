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
/* Keep this critical section short; timer APIs and logging stay outside it. */
static portMUX_TYPE s_relay_guard = portMUX_INITIALIZER_UNLOCKED;
static int64_t s_relay_deadline;
static bool s_ready;
static bool s_arming;
static bool s_arming_interrupted;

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
    uint64_t expiry = 0;
    esp_err_t timer_err = esp_timer_get_expiry_time(s_relay_off_timer, &expiry);
    esp_err_t gpio_err = ESP_OK;
    bool switched_off = false;
    bool unexpected = false;

    portENTER_CRITICAL(&s_relay_guard);
    if (s_arming) {
        /* Any callback during setup makes that attempt fail closed. */
        s_arming_interrupted = true;
        switched_off = true;
    } else if (esp_timer_get_time() >= s_relay_deadline) {
        switched_off = true;
    } else if (timer_err != ESP_OK || expiry == 0) {
        s_ready = false;
        unexpected = true;
        switched_off = true;
    }
    if (switched_off) {
        gpio_err = gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL);
        if (gpio_err != ESP_OK) s_ready = false;
    }
    portEXIT_CRITICAL(&s_relay_guard);

    if (unexpected) ESP_LOGE(TAG, "early timer callback without an armed timer");
    if (gpio_err != ESP_OK) ESP_LOGE(TAG, "relay OFF failed (%s)", esp_err_to_name(gpio_err));
    else if (switched_off) ESP_LOGI(TAG, "relay OFF");
}

esp_err_t
relay_unlock_async(uint32_t ms)
{
    esp_err_t err;

    if (s_relay_lock == NULL || ms == 0) {
        return ESP_ERR_INVALID_STATE;
    }
    xSemaphoreTake(s_relay_lock, portMAX_DELAY);
    portENTER_CRITICAL(&s_relay_guard);
    bool ready = s_ready;
    portEXIT_CRITICAL(&s_relay_guard);
    if (!ready) {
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
        portENTER_CRITICAL(&s_relay_guard);
        s_ready = false;
        esp_err_t off_err = gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL);
        portEXIT_CRITICAL(&s_relay_guard);
        if (off_err != ESP_OK) {
            ESP_LOGE(TAG, "relay OFF failed after timer stop failure");
        }
        ESP_LOGE(TAG, "off timer stop failed (%s)", esp_err_to_name(err));
        goto out;
    }

    portENTER_CRITICAL(&s_relay_guard);
    s_relay_deadline = esp_timer_get_time() + (int64_t)ms * 1000;
    s_arming = true;
    s_arming_interrupted = false;
    portEXIT_CRITICAL(&s_relay_guard);

    err = esp_timer_start_once(s_relay_off_timer, (uint64_t)ms * 1000);
    bool timer_started = err == ESP_OK;
    bool aborted = false;
    esp_err_t off_err = ESP_OK;
    portENTER_CRITICAL(&s_relay_guard);
    s_arming = false;
    if (err != ESP_OK || s_arming_interrupted || !s_ready ||
        esp_timer_get_time() >= s_relay_deadline) {
        aborted = true;
        if (err == ESP_OK) err = ESP_ERR_INVALID_STATE;
        off_err = gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL);
        if (off_err != ESP_OK) s_ready = false;
    } else {
        err = gpio_set_level(RELAY_GPIO, RELAY_ACTIVE_LEVEL);
        if (err != ESP_OK) {
            s_ready = false;
            off_err = gpio_set_level(RELAY_GPIO, RELAY_OFF_LEVEL);
        }
    }
    portEXIT_CRITICAL(&s_relay_guard);

    if (off_err != ESP_OK) ESP_LOGE(TAG, "relay OFF failed (%s)", esp_err_to_name(off_err));
    if (aborted && timer_started) {
        esp_err_t stop_err = esp_timer_stop(s_relay_off_timer);
        if (stop_err != ESP_OK && stop_err != ESP_ERR_INVALID_STATE) {
            portENTER_CRITICAL(&s_relay_guard);
            s_ready = false;
            portEXIT_CRITICAL(&s_relay_guard);
            ESP_LOGE(TAG, "off timer stop failed (%s)", esp_err_to_name(stop_err));
        }
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "relay pulse failed (%s)", esp_err_to_name(err));
        goto out;
    }
    ESP_LOGI(TAG, "relay ON for %u ms", (unsigned)ms);
out:
    xSemaphoreGive(s_relay_lock);
    return err;
}
