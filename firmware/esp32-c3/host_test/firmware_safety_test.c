#include <assert.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "esp_timer.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "access_log.h"
#include "challenge.h"
#include "relay.h"

typedef struct { int handle; char key[16]; unsigned char value[128]; size_t len; bool used; } entry_t;
static entry_t entries[32];
static esp_err_t partition_result;
static int erase_calls, gpio_level;
static int64_t clock_us;
static bool start_fails, expire_during_start, delay_during_start, blob_write_fails, gpio_off_fails;
static void (*timer_callback)(void *);
static pthread_t callback_thread;
static atomic_bool callback_attempted_lock, callback_done;
static atomic_bool timer_armed;
static uint64_t timer_expiry;
static bool callback_completed_during_start;
static _Thread_local bool in_callback;
static SemaphoreHandle_t challenge_lock;
static challenge_schedule_t challenge_schedule;
static ce_door_t challenge_door;
static atomic_bool challenge_waiting, challenge_done;
static uint8_t random_value;

const char *esp_err_to_name(esp_err_t err) { (void)err; return "test"; }
void esp_fill_random(void *buf, size_t len) { memset(buf, ++random_value, len); }
SemaphoreHandle_t xSemaphoreCreateMutex(void) {
    pthread_mutex_t *mutex = malloc(sizeof *mutex);
    assert(mutex && pthread_mutex_init(mutex, NULL) == 0);
    return mutex;
}
int xSemaphoreTake(SemaphoreHandle_t mutex, unsigned timeout) {
    (void)timeout;
    if (in_callback) atomic_store(&callback_attempted_lock, true);
    return pthread_mutex_lock(mutex) == 0;
}
int xSemaphoreGive(SemaphoreHandle_t mutex) { return pthread_mutex_unlock(mutex) == 0; }
int64_t esp_timer_get_time(void) { return clock_us; }
esp_err_t esp_timer_create(const esp_timer_create_args_t *args, esp_timer_handle_t *timer) {
    timer_callback = args->callback;
    *timer = (void *)1;
    return ESP_OK;
}
static void *expire(void *unused) {
    (void)unused;
    in_callback = true;
    timer_callback(NULL);
    atomic_store(&callback_done, true);
    return NULL;
}
static void *refresh_challenge(void *unused) {
    (void)unused;
    atomic_store(&challenge_waiting, true);
    xSemaphoreTake(challenge_lock, portMAX_DELAY);
    challenge_refresh(&challenge_schedule, &challenge_door);
    xSemaphoreGive(challenge_lock);
    atomic_store(&challenge_done, true);
    return NULL;
}
esp_err_t esp_timer_start_once(esp_timer_handle_t timer, uint64_t timeout) {
    (void)timer;
    if (start_fails) return ESP_ERR_INVALID_STATE;
    timer_expiry = (uint64_t)clock_us + timeout;
    atomic_store(&timer_armed, true);
    if (expire_during_start) {
        clock_us += (int64_t)timeout;
        atomic_store(&timer_armed, false);
        atomic_store(&callback_attempted_lock, false);
        atomic_store(&callback_done, false);
        assert(pthread_create(&callback_thread, NULL, expire, NULL) == 0);
        while (!atomic_load(&callback_attempted_lock) && !atomic_load(&callback_done)) {}
        callback_completed_during_start = atomic_load(&callback_done);
    } else if (delay_during_start) {
        clock_us += (int64_t)timeout;
    }
    return ESP_OK;
}
esp_err_t esp_timer_stop(esp_timer_handle_t timer) {
    (void)timer;
    return atomic_exchange(&timer_armed, false) ? ESP_OK : ESP_ERR_INVALID_STATE;
}
esp_err_t esp_timer_get_expiry_time(esp_timer_handle_t timer, uint64_t *expiry) {
    (void)timer;
    *expiry = atomic_load(&timer_armed) ? timer_expiry : 0;
    return ESP_OK;
}
esp_err_t gpio_set_level(int gpio, int level) {
    (void)gpio;
    if (level == 0 && gpio_off_fails) return ESP_ERR_INVALID_STATE;
    gpio_level = level;
    return ESP_OK;
}
esp_err_t gpio_config(const gpio_config_t *config) { (void)config; return ESP_OK; }

static entry_t *find(int handle, const char *key, bool create) {
    entry_t *free_entry = NULL;
    for (size_t i = 0; i < sizeof entries / sizeof entries[0]; i++) {
        if (entries[i].used && entries[i].handle == handle && !strcmp(entries[i].key, key)) return &entries[i];
        if (!entries[i].used && !free_entry) free_entry = &entries[i];
    }
    if (!create) return NULL;
    assert(free_entry);
    free_entry->used = true;
    free_entry->handle = handle;
    assert(strlen(key) < sizeof free_entry->key);
    strcpy(free_entry->key, key);
    return free_entry;
}
esp_err_t nvs_flash_init_partition(const char *name) { (void)name; return partition_result; }
esp_err_t nvs_flash_erase_partition(const char *name) { (void)name; erase_calls++; return ESP_OK; }
esp_err_t nvs_open(const char *name, int mode, nvs_handle_t *out) { (void)name; (void)mode; *out = 1; return ESP_OK; }
esp_err_t nvs_open_from_partition(const char *partition, const char *name, int mode, nvs_handle_t *out) {
    (void)partition; (void)name; (void)mode; *out = 2; return ESP_OK;
}
esp_err_t nvs_get_blob(nvs_handle_t handle, const char *key, void *out, size_t *length) {
    entry_t *entry = find(handle, key, false);
    if (!entry) return ESP_ERR_NVS_NOT_FOUND;
    if (*length < entry->len) return ESP_ERR_INVALID_STATE;
    memcpy(out, entry->value, entry->len);
    *length = entry->len;
    return ESP_OK;
}
esp_err_t nvs_set_blob(nvs_handle_t handle, const char *key, const void *value, size_t length) {
    if (blob_write_fails) return ESP_ERR_INVALID_STATE;
    entry_t *entry = find(handle, key, true);
    assert(length <= sizeof entry->value);
    memcpy(entry->value, value, length);
    entry->len = length;
    return ESP_OK;
}
esp_err_t nvs_get_u32(nvs_handle_t handle, const char *key, uint32_t *out) {
    size_t size = sizeof *out;
    return nvs_get_blob(handle, key, out, &size);
}
esp_err_t nvs_set_u32(nvs_handle_t handle, const char *key, uint32_t value) {
    return nvs_set_blob(handle, key, &value, sizeof value);
}
esp_err_t nvs_erase_key(nvs_handle_t handle, const char *key) {
    entry_t *entry = find(handle, key, false);
    if (!entry) return ESP_ERR_NVS_NOT_FOUND;
    entry->used = false;
    return ESP_OK;
}
esp_err_t nvs_commit(nvs_handle_t handle) { (void)handle; return ESP_OK; }

int main(void) {
    partition_result = ESP_ERR_NVS_NO_FREE_PAGES;
    assert(access_log_init() == ESP_ERR_NVS_NO_FREE_PAGES);
    assert(erase_calls == 0);
    partition_result = ESP_ERR_NVS_NEW_VERSION_FOUND;
    assert(access_log_init() == ESP_ERR_NVS_NEW_VERSION_FOUND);
    assert(erase_calls == 0);
    partition_result = ESP_OK;
    assert(access_log_init() == ESP_OK);

    uint32_t seq;
    access_log_rec_t record;
    assert(access_log_append(CE_OK, NULL, 0, false, &seq) == ESP_OK);
    assert(access_log_read(seq, &record) == ESP_OK);
    assert(record.flags & ACCESS_LOG_FLAG_ACTUATION_PENDING);
    blob_write_fails = true;
    assert(access_log_finish_grant(seq, true) != ESP_OK);
    blob_write_fails = false;
    assert(access_log_read(seq, &record) == ESP_OK);
    assert(record.flags & ACCESS_LOG_FLAG_ACTUATION_PENDING);
    assert(access_log_finish_grant(seq, false) == ESP_OK);
    assert(access_log_read(seq, &record) == ESP_OK);
    assert(!(record.flags & ACCESS_LOG_FLAG_ACTUATION_PENDING));
    assert(record.flags & ACCESS_LOG_FLAG_ACTUATION_FAILED);
    assert(access_log_append(CE_OK, NULL, 0, false, &seq) == ESP_OK);
    assert(access_log_finish_grant(seq, true) == ESP_OK);
    assert(access_log_read(seq, &record) == ESP_OK);
    assert(!(record.flags & (ACCESS_LOG_FLAG_ACTUATION_PENDING | ACCESS_LOG_FLAG_ACTUATION_FAILED)));

    relay_init();
    const uint8_t key[CE_KEY_LEN] = {0};
    ce_door_init(&challenge_door, 1, key, -100, 0, 0);
    challenge_init(&challenge_schedule, &challenge_door);
    challenge_lock = xSemaphoreCreateMutex();
    assert(challenge_lock);
    xSemaphoreTake(challenge_lock, portMAX_DELAY);
    clock_us += 20000000;
    assert(relay_unlock_async(3000) == ESP_OK && gpio_level == 1);
    clock_us += 3000000;
    pthread_t challenge_thread;
    assert(pthread_create(&challenge_thread, NULL, refresh_challenge, NULL) == 0);
    while (!atomic_load(&challenge_waiting)) {}
    atomic_store(&timer_armed, false);
    timer_callback(NULL);
    assert(gpio_level == 0 && !atomic_load(&challenge_done));
    xSemaphoreGive(challenge_lock);
    assert(pthread_join(challenge_thread, NULL) == 0);
    assert(atomic_load(&challenge_done) && random_value == 2);

    start_fails = true;
    assert(relay_unlock_async(3000) != ESP_OK && gpio_level == 0);
    start_fails = false;
    expire_during_start = true;
    assert(relay_unlock_async(3000) != ESP_OK);
    assert(pthread_join(callback_thread, NULL) == 0);
    assert(callback_completed_during_start);
    assert(gpio_level == 0);
    expire_during_start = false;
    delay_during_start = true;
    assert(relay_unlock_async(3000) != ESP_OK);
    assert(gpio_level == 0 && !atomic_load(&timer_armed));
    delay_during_start = false;
    assert(relay_unlock_async(3000) == ESP_OK && gpio_level == 1);
    expire_during_start = true;
    assert(relay_unlock_async(3000) != ESP_OK);
    assert(pthread_join(callback_thread, NULL) == 0);
    assert(callback_completed_during_start && gpio_level == 0);
    expire_during_start = false;
    assert(relay_unlock_async(3000) == ESP_OK && gpio_level == 1);
    clock_us += 1000000;
    assert(relay_unlock_async(3000) == ESP_OK && gpio_level == 1);
    timer_callback(NULL);
    assert(gpio_level == 1);
    assert(atomic_load(&timer_armed));
    clock_us += 3000000;
    atomic_store(&timer_armed, false);
    timer_callback(NULL);
    assert(gpio_level == 0);
    assert(relay_unlock_async(3000) == ESP_OK && gpio_level == 1);
    atomic_store(&timer_armed, false);
    timer_callback(NULL);
    assert(gpio_level == 0);
    assert(relay_unlock_async(3000) == ESP_ERR_INVALID_STATE);

    relay_init();
    assert(relay_unlock_async(3000) == ESP_OK && gpio_level == 1);
    gpio_off_fails = true;
    clock_us += 3000000;
    atomic_store(&timer_armed, false);
    timer_callback(NULL);
    assert(relay_unlock_async(3000) == ESP_ERR_INVALID_STATE);
    return 0;
}
