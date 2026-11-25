import uuid

import pytest

from ce_security.config import DEV_MASTER_KEY
from ce_security.protocol import (
    CREDENTIAL_LEN,
    CredentialFields,
    MacLabel,
    decode_credential,
    derive_door_key,
    encode_credential,
    mac_hex,
    verify_mac_hex,
    verify_tag,
)
from conftest import DOOR, USER, uid

KEY = derive_door_key(DEV_MASTER_KEY, DOOR)
FIELDS = CredentialFields(uuid.UUID(USER), uuid.UUID(DOOR), bytes(range(16)), bytes(range(16, 32)), 1_791_000_000, 60)


def test_credential_is_104_bytes_and_round_trips():
    cred = encode_credential(FIELDS, KEY)
    assert len(cred) == CREDENTIAL_LEN == 104
    assert decode_credential(cred) == FIELDS
    assert verify_tag(cred, KEY)
    assert str(FIELDS.credential_id) == str(uuid.UUID(bytes=bytes(range(16, 32))))


def test_flipping_any_single_bit_invalidates_the_credential():
    cred = encode_credential(FIELDS, KEY)
    for byte in range(len(cred)):
        for bit in range(8):
            bad = bytearray(cred)
            bad[byte] ^= 1 << bit
            assert not verify_tag(bytes(bad), KEY), (byte, bit)


def test_credential_for_one_door_does_not_verify_with_another_door_key():
    assert not verify_tag(encode_credential(FIELDS, KEY), derive_door_key(DEV_MASTER_KEY, uid(102)))


def test_door_keys_are_deterministic_distinct_and_case_insensitive():
    assert derive_door_key(DEV_MASTER_KEY, DOOR) == derive_door_key(DEV_MASTER_KEY, DOOR.upper())
    assert derive_door_key(DEV_MASTER_KEY, DOOR) != derive_door_key(DEV_MASTER_KEY, uid(102))
    with pytest.raises(TypeError):
        derive_door_key(b"short", DOOR)


def test_malformed_input_is_rejected_before_verification():
    cred = encode_credential(FIELDS, KEY)
    assert decode_credential(cred[:-1]) is None
    assert decode_credential(cred + b"\0") is None
    assert decode_credential(b"\x01" + cred[1:]) is None      # old version-1 format
    assert decode_credential(cred[:1] + b"\x01" + cred[2:]) is None  # reserved flags
    assert not verify_tag(b"x" * 10, KEY)


def test_encoder_refuses_out_of_range_fields():
    with pytest.raises(ValueError):
        encode_credential(CredentialFields(FIELDS.user_id, FIELDS.door_id, b"short", FIELDS.nonce, 0, 60), KEY)
    with pytest.raises(ValueError):
        encode_credential(CredentialFields(FIELDS.user_id, FIELDS.door_id, FIELDS.challenge, FIELDS.nonce, 2**32, 60), KEY)
    with pytest.raises(ValueError):
        encode_credential(CredentialFields(FIELDS.user_id, FIELDS.door_id, FIELDS.challenge, FIELDS.nonce, 0, 70000), KEY)


def test_labelled_macs_are_domain_separated():
    tag = mac_hex(KEY, MacLabel.LOG_BATCH, "{}")
    assert verify_mac_hex(KEY, MacLabel.LOG_BATCH, "{}", tag)
    assert not verify_mac_hex(KEY, MacLabel.REVOCATION_LIST, "{}", tag)
    assert not verify_mac_hex(KEY, MacLabel.LOG_BATCH, "{} ", tag)
    assert not verify_mac_hex(KEY, MacLabel.LOG_BATCH, "{}", "zz" * 32)
    assert not verify_mac_hex(KEY, MacLabel.LOG_BATCH, "{}", None)
