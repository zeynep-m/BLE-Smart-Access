# Mobile bench unlock test results (SW-T37)

Date: 2026-12-06

## Setup

- Phone: iPhone 13 with this app's bench unlock screen (`EXPO_PUBLIC_ENABLE_BENCH_UNLOCK=true`).
- Door: ESP32-C3 test board with a test key and the bench-only build that allows unlocks before the first
  revocation sync (`CONFIG_DOOR_DEV_ALLOW_UNSYNCED=y`), relay on GPIO10.
- Lock: 12 V cabinet solenoid on the relay contacts (see the firmware README, "2026-12-06: solenoid lock").
- Several unlocks were run, both with the solenoid connected and disconnected.

## Results

- With the solenoid connected, a granted unlock retracted the bolt for 3 s and then locked again.
- The door's serial log for one granted run (excerpt, as shown by `idf.py monitor`):

```text
I (215714) NimBLE: connection established; status=0
I (216044) NimBLE: mtu update event; conn_handle=1 cid=4 mtu=256
I (216374) NimBLE: subscribe event; conn_handle=1 attr_handle=8 reason=1 prevn=0 curn=0 previ=0 curi=1
I (244274) NimBLE: subscribe event; conn_handle=1 attr_handle=18 reason=1 prevn=0 curn=1 previ=0 curi=0
I (244754) DOOR_GATT: unlock_request received: 243 bytes
I (244764) DOOR_GATT: ce_verify reason=0 rssi=-62 dBm user=1 offline=1
I (244774) ACCESS_LOG: seq=7 written (stored=7 dropped=0)
I (244774) RELAY: relay ON for 3000 ms
I (244774) NimBLE: notify_tx event; conn_handle=1 attr_handle=18 status=0 is_indication=0
I (244784) DOOR_GATT: unlock_result granted/null notify rc=0
I (247774) RELAY: relay OFF
```

What the log shows:

- **MTU:** the iPhone 13 and the door negotiated 256 bytes (OQ-7).
- **Request:** the 243-byte `unlock_request` arrived complete and passed `ce_verify` (`reason=0`) at -62 dBm.
  `offline=1` comes from the bench-only unsynced build.
- **Order:** the access log record was written before the relay switched on and before the answer was sent.
- **Response:** the `granted` notification was sent with `rc=0`, about 30 ms after the request arrived
  (door-side time only).
- **Relay:** on for 3000 ms, then off.

## Not recorded or not tested

- The exact number of runs and their individual results.
- The firmware commit.
- Phone-side latency (the app had no timing display yet; see SW-T42).
- Disconnects, unknown outcomes, other phone models, an installed door, real door keys.
