#include "ce_verify.h"

#ifdef ESP_PLATFORM
/* ESP-IDF ships mbedTLS; on the ESP32-C3 SHA-256 is hardware-accelerated. */
#include "mbedtls/md.h"

int ce_hmac_sha256(const uint8_t *key, size_t key_len, const uint8_t *msg, size_t msg_len, uint8_t out[32])
{
    const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    if (info == NULL) return -1;
    return mbedtls_md_hmac(info, key, key_len, msg, msg_len, out) == 0 ? 0 : -1;
}

int ce_sha256(const uint8_t *msg, size_t msg_len, uint8_t out[32])
{
    const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    if (info == NULL) return -1;
    return mbedtls_md(info, msg, msg_len, out) == 0 ? 0 : -1;
}

#else
/* Host build (PC / CI): OpenSSL libcrypto. */
#include <openssl/evp.h>
#include <openssl/hmac.h>

int ce_hmac_sha256(const uint8_t *key, size_t key_len, const uint8_t *msg, size_t msg_len, uint8_t out[32])
{
    unsigned int out_len = 0;
    if (HMAC(EVP_sha256(), key, (int)key_len, msg, msg_len, out, &out_len) == NULL) return -1;
    return out_len == 32 ? 0 : -1;
}

int ce_sha256(const uint8_t *msg, size_t msg_len, uint8_t out[32])
{
    unsigned int out_len = 0;
    if (EVP_Digest(msg, msg_len, out, &out_len, EVP_sha256(), NULL) != 1) return -1;
    return out_len == 32 ? 0 : -1;
}
#endif
