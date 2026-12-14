# Mobile bench unlock test results (SW-T37)

Date: 2026-12-06

## Setup

- Phone: iPhone 13 with this app's bench unlock screen (`EXPO_PUBLIC_ENABLE_BENCH_UNLOCK=true`).
- Door: ESP32-C3 test board, firmware `f79d009`, with a test key and the bench-only build that allows unlocks before the first
  revocation sync (`CONFIG_DOOR_DEV_ALLOW_UNSYNCED=y`), relay on GPIO10.
- Lock: 12 V cabinet solenoid on the relay contacts (see the firmware README, "2026-12-06: solenoid lock").
- Several unlocks were run, both with the solenoid connected and disconnected. The door log of three granted
  runs was kept (below).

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

## Timing (door log)

The times come from the door's serial log (milliseconds since the board booted), so they cover what the door
sees. Run 3 is the log excerpt above; runs 1 and 2 are from a later boot of the same board:

```text
Run 1
I (4484)  NimBLE: connection established; status=0
I (4844)  NimBLE: mtu update event; mtu=256
I (5144)  NimBLE: subscribe event; attr_handle=8 ... curi=1
I (7034)  NimBLE: subscribe event; attr_handle=18 ... curn=1
I (7424)  DOOR_GATT: unlock_request received: 243 bytes
I (7424)  DOOR_GATT: ce_verify reason=0 rssi=-69 dBm user=1 offline=1
I (7434)  RELAY: relay ON for 3000 ms
I (7444)  DOOR_GATT: unlock_result granted/null notify rc=0

Run 2
I (111524) NimBLE: connection established; status=0
I (111884) NimBLE: mtu update event; mtu=256
I (112184) NimBLE: subscribe event; attr_handle=8 ... curi=1
I (113654) NimBLE: subscribe event; attr_handle=18 ... curn=1
I (114674) DOOR_GATT: unlock_request received: 243 bytes
I (114674) DOOR_GATT: ce_verify reason=0 rssi=-58 dBm user=1 offline=1
I (114684) RELAY: relay ON for 3000 ms
I (114704) DOOR_GATT: unlock_result granted/null notify rc=0
```

The app enables the status notification (`attr_handle=8`) when it connects, and the response notification
(`attr_handle=18`) as the first step after Unlock is pressed. The gap between the two is the tester's pause
before pressing Unlock, which the project target does not include.

| Run | Connected → ready | Pause before Unlock | Unlock started → `granted` sent | Without the pause | Request → `granted` (door) |
|---|---|---|---|---|---|
| 1 | 660 ms | 1890 ms | 410 ms | about 1.07 s | 20 ms |
| 2 | 660 ms | 1470 ms | 1050 ms | about 1.71 s | 30 ms |
| 3 | 660 ms | about 28 s | 510 ms | about 1.17 s | 30 ms |

- From the connection to the relay switching on took 2950 ms (run 1) and 3160 ms (run 2), but most of that is
  the pause before pressing Unlock.
- Without the pause, the door-side time was about 1.1 to 1.7 s, below the 2 s target. "Unlock started → granted"
  includes the status and challenge reads, the credential request to the backend, and the BLE write.
- The door itself answered 20 to 30 ms after the full request arrived.

This is a door-side estimate from three runs, not the full target measurement: it leaves out the time iOS
needs to connect before the door logs the connection, and the time for the `granted` notification to reach the
phone. The app's SW-T42 timing line measures both on the phone.

## Not recorded or not tested

- The exact number of runs and their individual results (only the three runs above were logged).
- Phone-side latency (the app had no timing display yet; see SW-T42), and a 20-run series.
- Disconnects, unknown outcomes, other phone models, an installed door, real door keys.
