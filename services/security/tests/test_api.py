import json

import pytest
from fastapi.testclient import TestClient

from ce_security.api.app import create_app
from ce_security.config import DEV_MASTER_KEY, Settings, load_settings
from ce_security.protocol import derive_door_key
from ce_security.sync import parse_revocation_message, sign_log_batch, sign_revocation_request
from conftest import CHALLENGE_B64, DEVICE, DOOR, DOOR2_BLE, DOOR_BLE, SIM_START, USER, USER_BLE, uid

H = {"X-Internal-Token": "test-token"}
RT = sign_revocation_request(DOOR_BLE, "ab" * 16, derive_door_key(DEV_MASTER_KEY, DOOR_BLE))   # door's tag for nonce ab..ab


@pytest.fixture
def client():
    return TestClient(create_app(Settings(master_key=DEV_MASTER_KEY, internal_token="test-token"), now=lambda: SIM_START))


def ctx(**over):
    base = {
        "user": {"user_id": USER, "ble_id": USER_BLE, "account_status": "active"},
        "door": {"door_id": DOOR, "ble_id": DOOR_BLE, "door_status": "active", "device_id": DEVICE,
                 "device_status": "active", "policy_version": 2},
        "grants": [{"grant_id": uid(302), "door_id": DOOR, "access_role": "member", "grant_status": "active",
                    "valid_from": "2026-01-01T00:00:00Z", "valid_until": None, "schedule_rule": {}}],
        "outstanding_credential": None,
    }
    base.update(over)
    return base


def check_body(**over):
    return {"user_id": USER, "door_id": DOOR, "device_challenge": CHALLENGE_B64, "context": ctx(), **over}


def test_health_needs_no_token(client):
    h = client.get("/healthz").json()
    assert (h["credential_version"], h["key_id"]) == (1, "ce-door-key/v1")


def test_internal_endpoints_require_the_shared_token(client):
    assert client.post("/internal/v1/access/check", json=check_body()).status_code == 401
    assert client.post("/internal/v1/access/check", json=check_body(), headers={"X-Internal-Token": "wrong"}).status_code == 401
    assert client.post("/internal/v1/access/check", json=check_body(), headers=H).status_code == 200
    assert client.post("/internal/v1/doors/key", json={"door_ble_id": 1}).status_code == 401


def test_check_access_granted_and_denied_bodies(client):
    ok = client.post("/internal/v1/access/check", headers=H, json=check_body(request_id="r1")).json()
    assert ok["decision"] == "GRANTED" and ok["reason_code"] == "OK" and ok["request_id"] == "r1"
    assert ok["issuance"]["device_id"] == DEVICE and ok["issuance"]["policy_version"] == 2
    c = ok["credential"]                                   # API AccessCredential
    assert set(c) == {"credential_id", "door_id", "issued_at", "expires_at", "blob"} and len(c["blob"]) == 107
    deny = client.post("/internal/v1/access/check", headers=H, json=check_body(context=ctx(grants=[]))).json()
    assert deny == {"decision": "DENIED", "reason_code": "NO_PERMISSION", "evaluated_at": deny["evaluated_at"],
                    "detail": deny["detail"]}


def test_sign_revocation_list_is_verifiable_by_the_door(client):
    r = client.post("/internal/v1/revocation-lists/sign", headers=H,
                    json={"door_ble_id": DOOR_BLE, "version": 7, "user_ble_ids": [5, USER_BLE], "nonce": "ab" * 16,
                          "config": {"offlineMode": "disabled", "rssiThreshold": -65}, "request_tag": RT}).json()
    parsed = parse_revocation_message(r["body"], r["tag"], derive_door_key(DEV_MASTER_KEY, DOOR_BLE), DOOR_BLE, 0, "ab" * 16)
    assert parsed.ok and parsed.version == 7 and parsed.user_ids == (2, 5)
    assert parsed.config == {"offlineMode": "disabled", "rssiThreshold": -65}
    bad = [{"door_ble_id": 0, "version": 1, "nonce": "ab" * 16, "request_tag": RT},
           {"door_ble_id": DOOR_BLE, "version": 1, "nonce": "short", "request_tag": RT},
           {"door_ble_id": DOOR_BLE, "version": 1, "nonce": "ab" * 16, "user_ble_ids": [0], "request_tag": RT},
           {"door_ble_id": DOOR_BLE, "version": 1, "nonce": "ab" * 16, "config": {"offlineMode": "maybe"}, "request_tag": RT},
           {"door_ble_id": DOOR_BLE, "version": 1, "nonce": "ab" * 16}]                  # no request_tag
    for body in bad:
        assert client.post("/internal/v1/revocation-lists/sign", headers=H, json=body).status_code in (400, 401, 422), body


def test_sign_revocation_list_refuses_a_fetch_the_door_did_not_sign(client):
    """OQ-8: a GET without the door's tag (someone who is not the door) gets no list."""
    for tag in ["00" * 32, sign_revocation_request(DOOR_BLE, "cd" * 16, derive_door_key(DEV_MASTER_KEY, DOOR_BLE)),
                sign_revocation_request(DOOR2_BLE, "ab" * 16, derive_door_key(DEV_MASTER_KEY, DOOR2_BLE))]:
        r = client.post("/internal/v1/revocation-lists/sign", headers=H,
                        json={"door_ble_id": DOOR_BLE, "version": 1, "nonce": "ab" * 16, "request_tag": tag})
        assert r.status_code == 401 and r.json() == {"ok": False, "error": "BAD_REQUEST_TAG"}


def test_verify_log_batch_returns_access_events_rows(client):
    body = json.dumps({"type": "log-batch", "doorId": DOOR_BLE, "bootId": 1, "uptimeMs": 9000, "records": [
        {"seq": 4, "bootId": 1, "uptimeMs": 4000, "event": "GRANTED", "reason": "OK", "userId": USER_BLE,
         "credentialId": "ab" * 16, "rssi": -55, "offline": True}]})
    tag = sign_log_batch(body, derive_door_key(DEV_MASTER_KEY, DOOR_BLE))
    r = client.post("/internal/v1/log-batches/verify", headers=H,
                    json={"door_ble_id": DOOR_BLE, "device_id": DEVICE, "body": body, "tag": tag}).json()
    assert r["ok"] and r["ack_up_to"] == 4 and len(r["ack_tag"]) == 64
    e = r["events"][0]
    assert (e["decision"], e["reason_code"], e["user_ble_id"], e["offline_review_required"]) == ("granted", "OK", USER_BLE, True)
    assert e["credential_ref"] == "abababab-abab-abab-abab-abababababab" and e["rssi_dbm"] == -55
    bad = client.post("/internal/v1/log-batches/verify", headers=H,
                      json={"door_ble_id": DOOR_BLE, "device_id": DEVICE, "body": body, "tag": "00" * 32})
    assert bad.status_code == 401 and bad.json()["error"] == "BAD_TAG"
    assert client.post("/internal/v1/log-batches/verify", headers=H,
                       json={"door_ble_id": DOOR_BLE, "device_id": "x", "body": body, "tag": tag}).status_code == 400


def test_door_key_endpoint_matches_the_contract_derivation(client):
    r = client.post("/internal/v1/doors/key", headers=H, json={"door_ble_id": DOOR_BLE}).json()
    assert r == {"door_ble_id": DOOR_BLE, "key_id": "ce-door-key/v1",
                 "door_key": derive_door_key(DEV_MASTER_KEY, DOOR_BLE).hex()}
    assert client.post("/internal/v1/doors/key", headers=H, json={"door_ble_id": 0}).status_code == 422


def test_non_ascii_token_is_a_401_not_a_500(client):
    r = client.post("/internal/v1/access/check", headers={"X-Internal-Token": "tökén".encode("latin-1")},
                    json=check_body())
    assert r.status_code == 401


def test_naive_times_are_rejected_with_422(client):
    c = ctx()
    c["grants"][0]["valid_from"] = "2026-01-01T00:00:00"
    r = client.post("/internal/v1/access/check", headers=H, json=check_body(context=c))
    assert r.status_code == 422


def test_settings_refuse_to_start_without_secrets():
    with pytest.raises(RuntimeError):
        load_settings({})
    with pytest.raises(RuntimeError):
        load_settings({"CE_MASTER_KEY": "00" * 16, "CE_INTERNAL_TOKEN": "t"})
    s = load_settings({"CE_MASTER_KEY": "ab" * 32, "CE_INTERNAL_TOKEN": "t"})
    assert s.master_key == bytes.fromhex("ab" * 32) and not s.dev_mode
    assert load_settings({"CE_DEV_MODE": "1"}).dev_mode
