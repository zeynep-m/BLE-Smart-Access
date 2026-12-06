#!/usr/bin/env python3
"""TEST ONLY: the Mac plays the phone. Finds the door over BLE, reads its status
and challenge, builds a credential with the TEST key from provision/door.csv,
writes the unlock request and prints the door's answer.

Usage (from firmware/esp32-c3, with bleak installed):
    python tools/unlock_test.py            one unlock
    python tools/unlock_test.py --replay   unlock, then the same request again
    python tools/unlock_test.py --stale    read a challenge, wait 65 s, then unlock
    python tools/unlock_test.py --pretty   same request with spaces/newlines (valid JSON)
    python tools/unlock_test.py --bad-version   "version": 10 (must be invalid_payload)
"""
import asyncio, json, os, sys

from bleak import BleakClient, BleakScanner

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_test_credential import build_request  # noqa: E402

BASE = "7f2a0000-7b4e-4c1a-9d8f-00000000000"
SVC, REQ, RESP, STATUS, CHAL = (BASE + n for n in "12345")


async def main():
    print("Scanning for the door (service %s) ..." % SVC)
    dev = await BleakScanner.find_device_by_filter(
        lambda d, ad: SVC in [u.lower() for u in ad.service_uuids], timeout=15.0)
    if dev is None:
        sys.exit("Door not found. Is the board powered? Disconnect nRF Connect on the phone first.")
    async with BleakClient(dev) as client:
        print("Connected to %s" % (dev.name or dev.address))
        answers = asyncio.Queue()
        await client.start_notify(RESP, lambda _, data: answers.put_nowait(bytes(data)))
        status = json.loads(bytes(await client.read_gatt_char(STATUS)))
        print("Status: door_ble_id=%s state=%s" % (status.get("door_ble_id"), status.get("state")))
        challenge = json.loads(bytes(await client.read_gatt_char(CHAL)))["challenge"]
        print("Challenge read")
        if "--stale" in sys.argv:
            print("Waiting 65 s so the challenge leaves the door's 60 s window ...")
            await asyncio.sleep(65)
        request = build_request(challenge)
        if "--pretty" in sys.argv:
            request = json.dumps(json.loads(request), indent=2)
        if "--bad-version" in sys.argv:
            request = json.dumps(dict(json.loads(request), version=10), separators=(",", ":"))

        async def send(label):
            await client.write_gatt_char(REQ, request.encode(), response=True)
            try:
                ans = json.loads(await asyncio.wait_for(answers.get(), 5.0))
            except asyncio.TimeoutError:
                print("%s: NO ANSWER within 5 s" % label)
                return
            print("%s: result=%s reason=%s" % (label, ans["result"], ans["reason"]))

        await send("Unlock request (%d bytes)" % len(request))
        if "--replay" in sys.argv:
            await send("Same request again")


asyncio.run(main())
