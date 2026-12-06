#include <assert.h>
#include <stdint.h>
#include <string.h>
#include "challenge.h"

#define PERIOD_US (20LL * 1000 * 1000)

static int64_t now_us;
static uint8_t next_random;
static uint8_t next_nonce;

int64_t esp_timer_get_time(void) { return now_us; }
void esp_fill_random(void *buf, size_t len) { memset(buf, ++next_random, len); }

static ce_reason_t
verify_with_challenge(ce_door_t *door, const uint8_t challenge[CE_CHALLENGE_LEN])
{
    uint8_t credential[CE_CRED_LEN] = {0};
    credential[0] = CE_CRED_VERSION;
    credential[CE_OFF_DOOR + 3] = 1;
    credential[CE_OFF_NONCE] = ++next_nonce;
    memcpy(credential + CE_OFF_CHALLENGE, challenge, CE_CHALLENGE_LEN);
    assert(ce_hmac_sha256(door->key, CE_KEY_LEN, credential, CE_SIGNED_LEN,
                          credential + CE_SIGNED_LEN) == 0);
    return ce_verify(door, credential, sizeof credential, -50, 0, NULL);
}

int
main(void)
{
    const uint8_t key[CE_KEY_LEN] = {0};
    ce_door_t door;
    challenge_schedule_t schedule;
    uint8_t initial[CE_CHALLENGE_LEN];

    ce_door_init(&door, 1, key, -100, 0, 0);
    challenge_init(&schedule, &door);
    memcpy(initial, ce_current_challenge(&door), sizeof initial);
    assert(next_random == 1);
    assert(verify_with_challenge(&door, initial) == CE_OK);

    now_us = PERIOD_US - 1;
    challenge_refresh(&schedule, &door);
    assert(next_random == 1);
    now_us = PERIOD_US;
    challenge_refresh(&schedule, &door);
    assert(next_random == 2);
    assert(verify_with_challenge(&door, initial) == CE_OK);
    challenge_refresh(&schedule, &door);
    assert(next_random == 2);

    now_us = 3 * PERIOD_US - 1;
    challenge_refresh(&schedule, &door);
    assert(next_random == 3);
    assert(verify_with_challenge(&door, initial) == CE_OK);
    now_us = 3 * PERIOD_US;
    challenge_refresh(&schedule, &door);
    assert(next_random == 4);
    assert(verify_with_challenge(&door, initial) == CE_STALE_CHALLENGE);

    uint8_t previous[CE_CHALLENGE_LEN];
    memcpy(previous, ce_current_challenge(&door), sizeof previous);
    now_us = 100 * PERIOD_US + PERIOD_US / 2;
    challenge_refresh(&schedule, &door);
    assert(next_random == 7);
    assert(verify_with_challenge(&door, previous) == CE_STALE_CHALLENGE);
    assert(schedule.next_rotation_us == 101 * PERIOD_US);
    now_us = 101 * PERIOD_US;
    challenge_refresh(&schedule, &door);
    assert(next_random == 8);
    return 0;
}
