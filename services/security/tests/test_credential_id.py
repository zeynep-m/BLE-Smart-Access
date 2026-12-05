"""credentialId (32 hex, on the door and in BLE logs) <-> credential_id / credential_ref (UUID, in PostgreSQL)."""

import pytest

from ce_security.protocol.keys import credential_id_to_uuid, credential_uuid_to_id
from ce_security.sync import sign_log_batch, verify_log_batch
from conftest import DEVICE, DOOR_BLE, SIM_START, request
from test_door import b64url_decode
from test_sync import KEY, batch_body


def test_hex_and_uuid_are_the_same_16_bytes():
    hex_id = "0123456789abcdef0123456789abcdef"
    assert credential_id_to_uuid(hex_id) == "01234567-89ab-cdef-0123-456789abcdef"
    assert credential_uuid_to_id("01234567-89AB-CDEF-0123-456789ABCDEF") == hex_id
    assert credential_uuid_to_id(credential_id_to_uuid("f" * 32)) == "f" * 32


@pytest.mark.parametrize("bad", ["0123", "0123456789ABCDEF0123456789ABCDEF", "g" * 32,
                                 "01234567-89ab-cdef-0123-456789abcdef", None])
def test_only_32_lower_case_hex_is_a_credential_id(bad):
    with pytest.raises(ValueError):
        credential_id_to_uuid(bad)


def test_door_log_event_points_at_its_issuance_row(engine, make_door):
    """The backend joins access_events.credential_ref = credential_issuances.credential_id, no conversion."""
    door = make_door()
    r = engine.check_access(request(challenge=door.advertisement()["challenge"]))
    raw = b64url_decode(r.credential.blob)
    assert raw[26:42].hex() == r.credential.credential_id                  # nonce bytes, hex on the wire
    assert r.issuance.credential_id == credential_id_to_uuid(r.credential.credential_id)

    assert door.present(raw, -50).ok
    assert door.queue.peek()[0]["credentialId"] == r.credential.credential_id   # BLE log record: hex

    body = batch_body(door)
    res = verify_log_batch(body, sign_log_batch(body, KEY), KEY, DOOR_BLE, DEVICE, SIM_START)
    assert res.events[0]["credential_ref"] == r.issuance.credential_id     # database: UUID, same value
