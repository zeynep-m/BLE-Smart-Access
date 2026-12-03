#!/usr/bin/env python3
"""TEST ONLY: build an unlock request (credential v1) for the door's current challenge.

Usage (from firmware/esp32-c3):
    python3 tools/make_test_credential.py '<challenge>' [user_ble_id]

<challenge> may be the 22-character base64url value, the challenge JSON, or the
hex that nRF Connect shows for it. Reads door_ble_id, device_ref and the TEST
door_key from provision/door.csv. Layout: contracts/credentials (80 bytes,
big-endian, tag = HMAC-SHA256(door_key, bytes[0..48))). Prints compact JSON.
"""
import base64, csv, hashlib, hmac, json, os, string, struct, sys, time, uuid


def b64u_enc(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def parse_challenge(arg):
    s = arg.strip().replace(" ", "").replace("\n", "")
    if s.startswith("0x"):
        s = s[2:]
    if len(s) > 44 and all(c in string.hexdigits for c in s):
        s = bytes.fromhex(s).decode()
    if s.startswith("{"):
        s = json.loads(s)["challenge"]
    raw = base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
    if len(raw) != 16:
        raise ValueError("challenge must be 16 bytes (22 base64url characters)")
    return raw


def load_door(csv_path=None):
    if csv_path is None:
        csv_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "provision", "door.csv")
    with open(csv_path) as f:
        vals = {row["key"]: row["value"] for row in csv.DictReader(f)}
    return int(vals["door_ble_id"]), int(vals["device_ref"]), bytes.fromhex(vals["door_key"])


def build_request(challenge_text, user=1, csv_path=None):
    """Compact JSON unlock request for this challenge, signed with the TEST door key."""
    challenge = parse_challenge(challenge_text)
    door, device, key = load_door(csv_path)
    signed = (struct.pack(">BBII", 1, 0, user, door) + challenge + os.urandom(16)
              + struct.pack(">IH", int(time.time()) & 0xFFFFFFFF, 60))
    assert len(signed) == 48
    cred = signed + hmac.new(key, signed, hashlib.sha256).digest()
    req = {"version": 1, "type": "unlock_request", "request_id": str(uuid.uuid4()),
           "device_ref": device, "door_ble_id": door, "credential": b64u_enc(cred)}
    return json.dumps(req, separators=(",", ":"))


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    user = int(sys.argv[2]) if len(sys.argv) > 2 else 1
    out = build_request(sys.argv[1], user)
    print(out)
    print("(%d bytes; write it within about 40 s of reading the challenge)" % len(out), file=sys.stderr)


if __name__ == "__main__":
    main()
