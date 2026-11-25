import json

import pytest
from fastapi.testclient import TestClient

from ce_security.api.app import create_app
from ce_security.config import DEV_MASTER_KEY, Settings, load_settings
from ce_security.protocol import derive_door_key
from ce_security.sync import parse_revocation_message, sign_log_batch
from conftest import DEVICE, DOOR, SIM_START, USER, uid

H = {"X-Internal-Token": "test-token"}


@pytest.fixture
def client():
    return TestClient(create_app(Settings(master_key=DEV_MASTER_KEY, internal_token="test-token"), now=lambda: SIM_START))


def ctx(**over):
    base = {
        "user": {"user_id": USER, "account_status": "active"},
        "door": {"door_id": DOOR, "door_status": "active", "device_id": DEVICE, "device_status": "active",
                 "policy_version": 2},
        "grants": [{"grant_id": uid(302), "door_id": DOOR, "access_role": "member", "grant_status": "active",
                    "valid_from": "2026-01-01T00:00:00Z", "valid_until": None, "schedule_rule": {}}],
        "outstanding_credential": None,
    }
    base.update(over)
    return base


def test_health_needs_no_token(client):
    assert client.get("/healthz").json()["credential_version"] == 2


def test_internal_endpoints_require_the_shared_token(client):
    body = {"user_id": USER, "door_id": DOOR, "challenge": "00" * 16, "context": ctx()}
    assert client.post("/internal/v1/access/check", json=body).status_code == 401
    assert client.post("/internal/v1/access/check", json=body, headers={"X-Internal-Token": "wrong"}).status_code == 401
    assert client.post("/internal/v1/access/check", json=body, headers=H).status_code == 200


def test_check_access_allow_and_deny_bodies(client):
    ok = client.post("/internal/v1/access/check", headers=H,
                     json={"request_id": "r1", "user_id": USER, "door_id": DOOR, "challenge": "00" * 16, "context": ctx()}).json()
    assert ok["decision"] == "ALLOW" and ok["request_id"] == "r1" and ok["issuance"]["device_id"] == DEVICE
    assert ok["issuance"]["policy_version"] == 2
    deny = client.post("/internal/v1/access/check", headers=H,
                       json={"user_id": USER, "door_id": DOOR, "challenge": "00" * 16, "context": ctx(grants=[])}).json()
    assert deny == {"decision": "DENY", "reason": "NO_PERMISSION", "evaluated_at": deny["evaluated_at"],
                    "detail": deny["detail"]}


def test_sign_revocation_list_is_verifiable_by_the_door(client):
    r = client.post("/internal/v1/revocation-lists/sign", headers=H,
                    json={"door_id": DOOR.upper(), "version": 7, "user_ids": [uid(5), USER], "nonce": "ab" * 16}).json()
    parsed = parse_revocation_message(r["body"], r["tag"], derive_door_key(DEV_MASTER_KEY, DOOR), DOOR, 0, "ab" * 16)
    assert parsed.ok and parsed.version == 7 and parsed.user_ids == tuple(sorted([uid(5), USER]))
    assert client.post("/internal/v1/revocation-lists/sign", headers=H,
                       json={"door_id": "x", "version": 1, "nonce": "ab" * 16}).status_code == 400
    assert client.post("/internal/v1/revocation-lists/sign", headers=H,
                       json={"door_id": DOOR, "version": 1, "nonce": "short"}).status_code == 400


def test_verify_log_batch_returns_access_events_rows(client):
    body = json.dumps({"type": "log-batch", "door_id": DOOR, "boot_id": 1, "uptime_ms": 9000, "records": [
        {"seq": 4, "boot_id": 1, "uptime_ms": 4000, "event": "granted", "reason": "OK", "user_id": USER,
         "credential_id": uid(77), "rssi": -55, "offline": True}]})
    tag = sign_log_batch(body, derive_door_key(DEV_MASTER_KEY, DOOR))
    r = client.post("/internal/v1/log-batches/verify", headers=H,
                    json={"door_id": DOOR, "device_id": DEVICE, "body": body, "tag": tag}).json()
    assert r["ok"] and r["ack_up_to"] == 4
    e = r["events"][0]
    assert (e["decision"], e["reason_code"], e["credential_ref"], e["offline_review_required"]) == ("granted", "OK", uid(77), True)
    bad = client.post("/internal/v1/log-batches/verify", headers=H,
                      json={"door_id": DOOR, "device_id": DEVICE, "body": body, "tag": "00" * 32})
    assert bad.status_code == 401 and bad.json()["error"] == "BAD_TAG"


def test_non_ascii_token_is_a_401_not_a_500(client):
    r = client.post("/internal/v1/access/check", headers={"X-Internal-Token": "tökén".encode("latin-1")},
                    json={"user_id": USER, "door_id": DOOR, "challenge": "00" * 16, "context": ctx()})
    assert r.status_code == 401


def test_naive_times_are_rejected_with_422(client):
    c = ctx()
    c["grants"][0]["valid_from"] = "2026-01-01T00:00:00"
    r = client.post("/internal/v1/access/check", headers=H,
                    json={"user_id": USER, "door_id": DOOR, "challenge": "00" * 16, "context": c})
    assert r.status_code == 422


def test_settings_refuse_to_start_without_secrets():
    with pytest.raises(RuntimeError):
        load_settings({})
    with pytest.raises(RuntimeError):
        load_settings({"CE_MASTER_KEY": "00" * 16, "CE_INTERNAL_TOKEN": "t"})
    s = load_settings({"CE_MASTER_KEY": "ab" * 32, "CE_INTERNAL_TOKEN": "t"})
    assert s.master_key == bytes.fromhex("ab" * 32) and not s.dev_mode
    assert load_settings({"CE_DEV_MODE": "1"}).dev_mode
