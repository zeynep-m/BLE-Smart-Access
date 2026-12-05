# ESP-IDF component. Drop this folder into the firmware project's components/
# directory; ESP-IDF picks it up automatically.
idf_component_register(
    SRCS "ce_verify.c" "ce_hmac_platform.c"
    INCLUDE_DIRS "."
    REQUIRES mbedtls
)
