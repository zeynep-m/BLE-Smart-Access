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
from ce_security.protocol.keys import b64url_decode_exact, b64url_encode
from conftest import DOOR2_BLE, DOOR_BLE, USER_BLE

KEY = derive_door_key(DEV_MASTER_KEY, DOOR_BLE)
FIELDS = CredentialFields(USER_BLE, DOOR_BLE, bytes(range(16)), bytes(range(16, 32)), 1_791_000_000, 60)


def test_credential_is_80_bytes_and_round_trips():
    cred = encode_credential(FIELDS, KEY)
    assert len(cred) == CREDENTIAL_LEN == 80
    assert decode_credential(cred) == FIELDS
    assert verify_tag(cred, KEY)
    assert FIELDS.credential_id == bytes(range(16, 32)).hex()


def test_wire_layout_matches_the_api_contract():
    """contracts/api/openapi.yaml, AccessCredential: version u8 | flags u8 | user u32 | door u32 |
    challenge 16 | nonce 16 | issuedAt u32 | ttl u16 | HMAC-SHA256(door_key, bytes 0..47) 32."""
    f = CredentialFields(0x01020304, 0x0A0B0C0D, bytes([0xC0] * 16), bytes([0xD0] * 16), 0x11223344, 0x5566)
    cred = encode_credential(f, KEY)
    assert cred[:10].hex() == "0100" + "01020304" + "0a0b0c0d"
    assert cred[10:26] == bytes([0xC0] * 16) and cred[26:42] == bytes([0xD0] * 16)
    assert cred[42:48].hex() == "112233445566"
    import hashlib
    import hmac
    assert cred[48:] == hmac.new(KEY, cred[:48], hashlib.sha256).digest()


def test_flipping_any_single_bit_invalidates_the_credential():
    cred = encode_credential(FIELDS, KEY)
    for byte in range(len(cred)):
        for bit in range(8):
            bad = bytearray(cred)
            bad[byte] ^= 1 << bit
            assert not verify_tag(bytes(bad), KEY), (byte, bit)


def test_credential_for_one_door_does_not_verify_with_another_door_key():
    assert not verify_tag(encode_credential(FIELDS, KEY), derive_door_key(DEV_MASTER_KEY, DOOR2_BLE))


def test_door_keys_follow_the_contract_derivation_and_differ_per_door():
    import hashlib
    import hmac
    expect = hmac.new(DEV_MASTER_KEY, b"ce-door-key/v1/1", hashlib.sha256).digest()
    assert derive_door_key(DEV_MASTER_KEY, 1) == expect
    assert derive_door_key(DEV_MASTER_KEY, 1) != derive_door_key(DEV_MASTER_KEY, 2)
    with pytest.raises(TypeError):
        derive_door_key(b"short", 1)
    for bad in (0, -1, 2**32, "1", True, 1.0):
        with pytest.raises(ValueError):
            derive_door_key(DEV_MASTER_KEY, bad)


def test_malformed_input_is_rejected_before_verification():
    cred = encode_credential(FIELDS, KEY)
    assert decode_credential(cred[:-1]) is None
    assert decode_credential(cred + b"\0") is None
    assert decode_credential(b"\x02" + cred[1:]) is None      # unknown version
    assert decode_credential(cred[:1] + b"\x01" + cred[2:]) is None  # reserved flags
    assert not verify_tag(b"x" * 10, KEY)


def test_encoder_refuses_out_of_range_fields():
    ok = dict(user_ble_id=1, door_ble_id=1, challenge=FIELDS.challenge, nonce=FIELDS.nonce, issued_at=0, ttl_seconds=60)
    for bad in (dict(challenge=b"short"), dict(nonce=b"x"), dict(issued_at=2**32), dict(ttl_seconds=70000),
                dict(user_ble_id=0), dict(door_ble_id=2**32)):
        with pytest.raises(ValueError):
            encode_credential(CredentialFields(**{**ok, **bad}), KEY)


def test_base64url_helpers_are_strict_and_unpadded():
    raw = bytes(range(16))
    text = b64url_encode(raw)
    assert len(text) == 22 and "=" not in text
    assert b64url_decode_exact(text, 16) == raw
    for bad in (text + "=", text[:-1], text + "A", text.replace(text[0], "+", 1), "", "A" * 22 + "\n"):
        with pytest.raises(ValueError):
            b64url_decode_exact(bad, 16)
    with pytest.raises(ValueError):                      # non-canonical trailing bits
        b64url_decode_exact("AAAAAAAAAAAAAAAAAAAAAB", 16)


def test_labelled_macs_are_domain_separated():
    tag = mac_hex(KEY, MacLabel.LOG_BATCH, "{}")
    assert verify_mac_hex(KEY, MacLabel.LOG_BATCH, "{}", tag)
    assert not verify_mac_hex(KEY, MacLabel.REVOCATION_LIST, "{}", tag)
    assert not verify_mac_hex(KEY, MacLabel.LOG_BATCH, "{} ", tag)
    assert not verify_mac_hex(KEY, MacLabel.LOG_BATCH, "{}", "zz" * 32)
    assert not verify_mac_hex(KEY, MacLabel.LOG_BATCH, "{}", None)
    assert MacLabel.LOG_BATCH == "ce-logbatch/v1" and MacLabel.REVOCATION_LIST == "ce-revlist/v1"
