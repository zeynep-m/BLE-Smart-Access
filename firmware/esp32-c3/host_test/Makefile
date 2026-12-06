# Builds and runs the C verification core on a PC against the Python-generated
# vectors. Needs a C compiler and OpenSSL's libcrypto (on Windows use WSL).
#   make -C firmware/esp32-c3/host_test
CC      ?= cc
CFLAGS  ?= -std=c11 -Wall -Wextra -Wpedantic -Werror -O2
CORE    := ../components/ce_verify
SRC     := $(CORE)/ce_verify.c $(CORE)/ce_hmac_platform.c main.c

.PHONY: test safety-test clean
test: ce_host_test safety-test challenge_test
	./ce_host_test
	./challenge_test

safety-test: firmware_safety_test
	./firmware_safety_test

firmware_safety_test: firmware_safety_test.c ../main/relay.c ../main/access_log.c ../main/challenge.c $(CORE)/ce_verify.c $(CORE)/ce_hmac_platform.c
	$(CC) $(CFLAGS) -Wno-unused-parameter -Istubs -I../main -I$(CORE) $^ -o $@ -pthread -lcrypto

ce_host_test: $(SRC) $(CORE)/ce_verify.h test_vectors.h
	$(CC) $(CFLAGS) -I$(CORE) $(SRC) -o $@ -lcrypto

challenge_test: challenge_test.c ../main/challenge.c $(CORE)/ce_verify.c $(CORE)/ce_hmac_platform.c
	$(CC) $(CFLAGS) -Istubs -I../main -I$(CORE) $^ -o $@ -lcrypto

clean:
	rm -f ce_host_test firmware_safety_test challenge_test
