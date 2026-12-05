"""The CE services must speak the shared API contract (contracts/api/openapi.yaml).

The schemas are read from the contract file itself, so a change there that the CE
code does not follow fails here:
  - what the app receives on POST /access/credentials (CredentialGranted / CredentialDenied),
  - what the door sends (LogBatch) and receives (RevocationListMessage),
  - what the backend answers the door (LogBatchAck).
"""

import json
import sys
from pathlib import Path

import pytest
import yaml
from jsonschema import Draft202012Validator

sys.path.insert(0, str(Path(__file__).resolve().parent))

from world import build_world  # noqa: E402
from ce_security.sync import sign_revocation_request  # noqa: E402

SPEC = yaml.safe_load((Path(__file__).resolve().parents[3] / "contracts" / "api" / "openapi.yaml").read_text(encoding="utf-8"))


def check(name: str, instance) -> None:
    schema = {"$ref": f"#/components/schemas/{name}", "components": SPEC["components"]}
    errors = list(Draft202012Validator(schema).iter_errors(instance))
    assert not errors, f"{name}: " + "; ".join(f"{list(e.path)}: {e.message}" for e in errors)


@pytest.fixture
def w(tmp_path):
    return build_world(tmp_path)


def test_credential_responses_match_the_contract(w):
    door = w.door(101)
    assert door.sync(w.transport)["ok"]
    granted = w.phone(2).request(door)
    check("CredentialGranted", granted)
    check("CredentialDenied", w.phone(2).request(door))                       # OUTSTANDING_CREDENTIAL
    check("CredentialDenied", w.phone(1).request(w.door(103)))                # DOOR_UNKNOWN
    check("CredentialDenied", w.phone(99).request(door))                      # USER_UNKNOWN


def test_every_door_log_record_and_batch_match_the_contract(w):
    door = w.door(101)
    assert door.sync(w.transport)["ok"]
    w.phone(2).open(door, -50)                                     # granted
    w.phone(2).open(door, -50)                                     # denied by the backend: nothing reaches the door
    door.present(b"junk", -50)                                     # BAD_FORMAT
    r = w.phone(1).request(door)
    door.present(__import__("base64").urlsafe_b64decode(r["credential"]["blob"] + "=="), -90)   # TOO_FAR
    batch = json.dumps({"type": "log-batch", "doorId": door.door_ble_id, "bootId": door.boot_id,
                        "uptimeMs": door.uptime_ms(), "records": door.queue.peek()})
    check("LogBatch", json.loads(batch))
    assert len(door.queue.peek()) == 3
    ack, ack_tag = w.backend.door_logs(door.door_ble_id, batch, __import__("ce_security.sync", fromlist=["x"]).sign_log_batch(batch, door.door_key))
    check("LogBatchAck", ack)
    assert ack == {"accepted": 3, "duplicates": 0, "ackUpTo": 3} and len(ack_tag) == 64


def test_revocation_list_matches_the_contract_and_its_tag_is_hex(w):
    door = w.door(101)
    w.backend.disable_user(w.backend.db["users"][2]["user_id"])
    nonce = door.new_sync_nonce()
    body, tag = w.backend.door_revocations(door.door_ble_id, nonce,
                                           sign_revocation_request(door.door_ble_id, nonce, door.door_key))
    msg = json.loads(body)
    check("RevocationListMessage", msg)
    assert msg["userIds"] == [3] and len(tag) == 64 and int(tag, 16) >= 0


def test_the_contract_still_says_what_the_ce_code_assumes():
    """If Software changes one of these in openapi.yaml the CE side must be changed on purpose."""
    s = SPEC["components"]["schemas"]
    assert s["CredentialId"]["pattern"] == "^[0-9a-f]{32}$"
    assert s["AccessCredential"]["properties"]["blob"]["pattern"] == "^[A-Za-z0-9_-]{107}$"       # 80 bytes
    assert s["CredentialRequest"]["properties"]["deviceChallenge"]["pattern"] == "^[A-Za-z0-9_-]{22}$"   # 16 bytes
    assert s["Decision"]["enum"] == ["GRANTED", "DENIED"]
    assert s["Door"]["properties"]["offlineMode"]["enum"] == ["enabled", "disabled"]
    assert s["BleId"]["maximum"] == 4294967295
    assert SPEC["components"]["securitySchemes"]["deviceTag"]["name"] == "X-CE-Tag"
    from ce_security.policy.schedule import DAYS
    assert tuple(s["Schedule"]["properties"]["days"]["items"]["enum"]) == DAYS
    from ce_security.protocol.reasons import DoorReason, PolicyReason
    known = set(s["ReasonCode"]["enum"])
    assert {r.value for r in PolicyReason} <= known
    assert {r.name for r in DoorReason if r.name != "OFFLINE_NOT_ALLOWED"} <= known
