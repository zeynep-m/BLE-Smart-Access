#ifndef DOOR_CHALLENGE_H
#define DOOR_CHALLENGE_H

#include <stdint.h>
#include "ce_verify.h"

typedef struct {
    int64_t next_rotation_us;
} challenge_schedule_t;

/* The caller must serialize these operations with all access to the door state. */
void challenge_init(challenge_schedule_t *schedule, ce_door_t *door);
void challenge_refresh(challenge_schedule_t *schedule, ce_door_t *door);

#endif
