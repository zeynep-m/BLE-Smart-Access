#pragma once
#include <stdint.h>
#define RELAY_GPIO          10
#define RELAY_ACTIVE_LEVEL  1   /* 1 = relay on when IN is HIGH */
void relay_init(void);
void relay_pulse_ms(uint32_t ms);
void relay_selftest(void);
void relay_unlock_async(uint32_t ms);  /* non-blocking unlock pulse */
