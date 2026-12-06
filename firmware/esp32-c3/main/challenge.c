#include "challenge.h"
#include "esp_random.h"
#include "esp_timer.h"

#define CHALLENGE_PERIOD_US (20LL * 1000 * 1000)

static void
rotate(ce_door_t *door)
{
    uint8_t fresh[CE_CHALLENGE_LEN];
    esp_fill_random(fresh, sizeof fresh);
    ce_rotate_challenge(door, fresh);
}

void
challenge_init(challenge_schedule_t *schedule, ce_door_t *door)
{
    rotate(door);
    schedule->next_rotation_us = esp_timer_get_time() + CHALLENGE_PERIOD_US;
}

void
challenge_refresh(challenge_schedule_t *schedule, ce_door_t *door)
{
    int64_t now = esp_timer_get_time();
    if (now < schedule->next_rotation_us) return;

    int64_t elapsed = now - schedule->next_rotation_us;
    int64_t periods = 1 + elapsed / CHALLENGE_PERIOD_US;
    int64_t rotations = periods < CE_RING_SIZE ? periods : CE_RING_SIZE;
    for (int64_t i = 0; i < rotations; i++) rotate(door);
    schedule->next_rotation_us = now + CHALLENGE_PERIOD_US - elapsed % CHALLENGE_PERIOD_US;
}
