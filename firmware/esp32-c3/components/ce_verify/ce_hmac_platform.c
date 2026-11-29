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

int ce_hmac_sha256_2(const uint8_t *key, size_t key_len, const uint8_t *a, size_t a_len,
                     const uint8_t *b, size_t b_len, uint8_t out[32])
{
    const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    mbedtls_md_context_t ctx;
    int rc;
    if (info == NULL) return -1;
    mbedtls_md_init(&ctx);
    rc = mbedtls_md_setup(&ctx, info, 1);
    if (rc == 0) rc = mbedtls_md_hmac_starts(&ctx, key, key_len);
    if (rc == 0) rc = mbedtls_md_hmac_update(&ctx, a, a_len);
    if (rc == 0) rc = mbedtls_md_hmac_update(&ctx, b, b_len);
    if (rc == 0) rc = mbedtls_md_hmac_finish(&ctx, out);
    mbedtls_md_free(&ctx);
    return rc == 0 ? 0 : -1;
}

#else
/* Host build (PC / CI): OpenSSL libcrypto. */
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/core_names.h>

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
int ce_hmac_sha256_2(const uint8_t *key, size_t key_len, const uint8_t *a, size_t a_len,
                     const uint8_t *b, size_t b_len, uint8_t out[32])
{
    EVP_MAC *mac = EVP_MAC_fetch(NULL, "HMAC", NULL);
    EVP_MAC_CTX *ctx = mac ? EVP_MAC_CTX_new(mac) : NULL;
    char digest[] = "SHA256";
    OSSL_PARAM params[] = { OSSL_PARAM_construct_utf8_string(OSSL_MAC_PARAM_DIGEST, digest, 0), OSSL_PARAM_construct_end() };
    size_t out_len = 0;
    int ok = ctx != NULL && EVP_MAC_init(ctx, key, key_len, params) == 1 && EVP_MAC_update(ctx, a, a_len) == 1
             && EVP_MAC_update(ctx, b, b_len) == 1 && EVP_MAC_final(ctx, out, &out_len, 32) == 1 && out_len == 32;
    EVP_MAC_CTX_free(ctx);
    EVP_MAC_free(mac);
    return ok ? 0 : -1;
}
#endif
