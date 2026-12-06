/*
 * Lock relay output (EEE). GPIO10 drives an NPN stage (2N2222A, 1 kOhm base resistor,
 * 10 kOhm base pull-down) that pulls the low-level-triggered relay module's IN to GND.
 * GPIO high = relay on. While the chip is in reset or boot the pin floats and the
 * pull-down keeps the relay off, so the lock stays closed (verified 2026-12-05).
 */
#pragma once
#include <stdint.h>
#include "esp_err.h"

#define RELAY_GPIO          10
#define RELAY_ACTIVE_LEVEL  1

void relay_init(void);

/* Non-blocking unlock pulse. The off timer is armed first; the relay is switched on
 * only if that succeeded, so it can never stay on. Returns ESP_OK if the relay is on
 * and will switch off after ms, otherwise an error with the relay off. */
esp_err_t relay_unlock_async(uint32_t ms);
