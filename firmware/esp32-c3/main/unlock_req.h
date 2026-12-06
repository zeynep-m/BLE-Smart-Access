/*
 * Unlock request parsing and validation, BLE contract SW-T5 (contracts/ble/ble-contract.md,
 * "Request and response"). Pure C plus cJSON, no BLE: host-tested in tools/host_test_unlock_req.
 */
#pragma once
#include <stddef.h>
#include <stdint.h>
#include "ce_verify.h"

#define UNLOCK_REQ_ID_LEN 36    /* UUID text, 8-4-4-4-12 */
#define UNLOCK_REQ_CRED_B64 107 /* base64url of the 80-byte credential, no padding */

typedef struct {
    char request_id[UNLOCK_REQ_ID_LEN + 1]; /* set whenever the field is a valid UUID, even if
                                               another field is invalid, so the answer can echo it */
    uint8_t rid[16];                        /* request_id as bytes, for the reuse check */
    uint32_t device_ref;
    uint32_t door_ble_id;
    uint8_t cred[CE_CRED_LEN];
} unlock_req_t;

/* Parse `json` (exactly len bytes, no embedded NUL) as a version 1 unlock_request.
 * Checks: well-formed JSON object, nesting depth, every required field with the right
 * type and range (version == 1, type, request_id UUID, device_ref and door_ble_id in
 * 1..4294967295, credential = 107 base64url characters that decode to 80 bytes), and
 * that door_ble_id equals the door id inside the credential. Unknown extra fields are
 * ignored (additive fields are allowed by the contract).
 * Returns 0 if valid, -1 otherwise. Buffers holding the credential are zeroed. */
int unlock_req_parse(const char *json, size_t len, unlock_req_t *out);

/* Strict base64url decode (no padding, no other alphabets, zero trailing bits).
 * Returns the number of bytes written, or -1. */
int unlock_b64url_decode(const char *in, size_t in_len, uint8_t *out, size_t out_max);
