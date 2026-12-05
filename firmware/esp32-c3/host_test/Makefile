# Builds and runs the C verification core on a PC against the Python-generated
# vectors. Needs a C compiler and OpenSSL's libcrypto (on Windows use WSL).
#   make -C firmware/esp32-c3/host_test
CC      ?= cc
CFLAGS  ?= -std=c11 -Wall -Wextra -Wpedantic -Werror -O2
CORE    := ../components/ce_verify
SRC     := $(CORE)/ce_verify.c $(CORE)/ce_hmac_platform.c main.c

.PHONY: test clean
test: ce_host_test
	./ce_host_test

ce_host_test: $(SRC) $(CORE)/ce_verify.h test_vectors.h
	$(CC) $(CFLAGS) -I$(CORE) $(SRC) -o $@ -lcrypto

clean:
	rm -f ce_host_test
