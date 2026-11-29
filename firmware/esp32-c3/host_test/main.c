/* Host-side test: run the C core through the vectors produced by the Python
 * reference and require identical results at every step.
 *   make -C firmware/esp32-c3/host_test
 */
#include <stdio.h>
#include <string.h>

#include "ce_verify.h"
#include "test_vectors.h"

static ce_door_t door;   /* static, as it would be on the device */

int main(void)
{
    ce_door_init(&door, VEC_DOOR_BLE_ID, VEC_KEY, VEC_RSSI_THRESHOLD, VEC_OFFLINE_DENY, VEC_MAX_SYNC_AGE_MS);
    if (ce_set_revoked(&door, 1, VEC_REVOKED, VEC_REVOKED_COUNT) != 0) {
        puts("FAIL: ce_set_revoked");
        return 1;
    }

    int failures = 0, checks = 0;
    for (size_t i = 0; i < VEC_STEP_COUNT; i++) {
        const vec_step_t *s = &VEC_STEPS[i];
        if (s->kind == VEC_ROTATE) {
            ce_rotate_challenge(&door, s->data);
            if (memcmp(ce_current_challenge(&door), s->data, CE_CHALLENGE_LEN) != 0) {
                printf("FAIL  %-60s advertised challenge mismatch\n", s->name);
                failures++;
            }
            continue;
        }
        checks++;
        ce_ids_t ids;
        ce_reason_t got = ce_verify(&door, s->data, s->len, s->rssi, s->sync_age, &ids);
        int ok = (int)got == s->expected;
        printf("%s  %-72s got %d\n", ok ? "ok  " : "FAIL", s->name, (int)got);
        if (!ok) failures++;
    }

    {   /* OQ-8: tag of the revocation-list fetch must equal the Python reference */
        char tag[65];
        int ok = ce_revreq_tag(&door, VEC_REVREQ_NONCE, tag) == 0 && strcmp(tag, VEC_REVREQ_TAG) == 0;
        int bad = ce_revreq_tag(&door, "NOT-HEX-0123456789abcdef01234567", tag) == -1;
        checks += 2;
        printf("%s  %-72s\n", ok ? "ok  " : "FAIL", "revocation-list fetch tag matches Python");
        printf("%s  %-72s\n", bad ? "ok  " : "FAIL", "revocation-list fetch tag refuses a bad nonce");
        failures += !ok + !bad;
    }
    {   /* OQ-13: signed log-upload ack must verify like the Python reference, and nothing else */
        const uint8_t *b = (const uint8_t *)VEC_LOGACK_BODY;
        size_t bl = strlen(VEC_LOGACK_BODY);
        char forged[65];
        int ok = ce_logack_verify(&door, b, bl, VEC_LOGACK_UP_TO, VEC_LOGACK_TAG) == 1;
        int other_n = ce_logack_verify(&door, b, bl, VEC_LOGACK_UP_TO + 1, VEC_LOGACK_TAG) == 0;
        int other_body = ce_logack_verify(&door, b, bl - 1, VEC_LOGACK_UP_TO, VEC_LOGACK_TAG) == 0;
        memcpy(forged, VEC_LOGACK_TAG, 65);
        forged[0] = forged[0] == '0' ? '1' : '0';
        int bad_tag = ce_logack_verify(&door, b, bl, VEC_LOGACK_UP_TO, forged) == 0;
        checks += 4;
        printf("%s  %-72s\n", ok ? "ok  " : "FAIL", "signed log ack matches Python");
        printf("%s  %-72s\n", other_n ? "ok  " : "FAIL", "log ack refused for another ackUpTo");
        printf("%s  %-72s\n", other_body ? "ok  " : "FAIL", "log ack refused for another batch");
        printf("%s  %-72s\n", bad_tag ? "ok  " : "FAIL", "forged log ack refused");
        failures += !ok + !other_n + !other_body + !bad_tag;
    }
    {   /* log upload tag (ce-logbatch/v1) must equal the Python reference */
        char tag[65];
        int ok = ce_logbatch_tag(&door, (const uint8_t *)VEC_LOGACK_BODY, strlen(VEC_LOGACK_BODY), tag) == 0
                 && strcmp(tag, VEC_LOGBATCH_TAG) == 0;
        checks++;
        printf("%s  %-72s\n", ok ? "ok  " : "FAIL", "log batch tag matches Python");
        failures += !ok;
    }
    {   /* signed revocation lists: same verdict as the Python parser, and the same door state after */
        static ce_door_t rd;
        ce_door_init(&rd, VEC_DOOR_BLE_ID, VEC_KEY, VEC_RSSI_THRESHOLD, VEC_OFFLINE_DENY, VEC_MAX_SYNC_AGE_MS);
        ce_set_revoked(&rd, 1, NULL, 0);
        for (size_t i = 0; i < VEC_REVLIST_COUNT; i++) {
            const vec_revlist_t *c = &VEC_REVLISTS[i];
            int got = (int)ce_revlist_apply(&rd, c->body, strlen(c->body), c->tag, c->nonce);
            int ok = got == c->expected && rd.revoked_version == c->version && rd.revoked_count == c->count
                     && rd.offline_deny == c->offline_deny && rd.rssi_threshold_dbm == c->rssi
                     && (c->count == 0 || rd.revoked[0] == c->first_id);
            checks++;
            printf("%s  %-72s got %d\n", ok ? "ok  " : "FAIL", c->name, got);
            failures += !ok;
        }
        checks++;
        int bad = ce_revlist_apply(&rd, VEC_REVLISTS[0].body, strlen(VEC_REVLISTS[0].body), "short", VEC_REVLISTS[0].nonce)
                  == CE_REVLIST_BAD_TAG;
        printf("%s  %-72s\n", bad ? "ok  " : "FAIL", "malformed tag -> BAD_TAG");
        failures += !bad;
    }
    printf("\n%d checks, %d failures, door state %zu bytes\n", checks, failures, sizeof(door));
    return failures == 0 ? 0 : 1;
}
