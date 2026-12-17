# Schematics

Circuit and wiring of the door device (EEE-T14). This is the circuit that was tested on the bench
(see [door device test results](../../docs/door-device-test-results.md)); part details are in
[components](../components/README.md).

## Overview

```
USB 5 V ──► ESP32-C3 Super Mini ──GPIO10──► NPN driver ──► relay module ──NO/COM──► 12 V solenoid lock
                                                                 ▲
                                                     12 V / 1 A adapter (lock only)
```

The device has two separate circuits:

- **Low-voltage side (5 V / 3.3 V):** ESP32-C3, NPN driver stage and the relay module's coil side. Powered over
  USB-C.
- **Lock side (12 V):** adapter, relay contacts, solenoid lock, flyback diode and supply capacitor.

The two sides are coupled only through the relay contacts. **There is no common ground between them.**

## ESP32-C3 pins used

| Pin | Use |
|---|---|
| `10` | Relay driver output (`RELAY_GPIO` in `firmware/esp32-c3/main/relay.h`), high = unlock |
| `5V` | Supply for the relay module (VCC) |
| `G` | Common ground of the low-voltage side |

No other pin is connected. Pins `2`, `8` and `9` are strapping pins on the ESP32-C3 and must stay
unconnected, otherwise the board may not boot normally. `20` / `21` are the console UART.

## Low-voltage side: relay driver

```
ESP32 10 ──[1 kΩ]──┬── B
                   │      2N2222A    C ─────────── relay module IN
                [10 kΩ]   E
                   │      │
ESP32 G ───────────┴──────┴────────────────────── relay module GND
ESP32 5V ──────────────────────────────────────── relay module VCC
```

| # | From | To |
|---|---|---|
| 1 | ESP32 `10` | 1 kΩ |
| 2 | 1 kΩ | 2N2222A base |
| 3 | 2N2222A base | 10 kΩ |
| 4 | 10 kΩ | GND |
| 5 | 2N2222A emitter | GND |
| 6 | 2N2222A collector | relay module IN |
| 7 | ESP32 `5V` | relay module VCC |
| 8 | ESP32 `G` | GND (relay module GND, 10 kΩ, emitter) |

Transistor pinout as used: E-B-C.

**Why a driver stage.** The HW-307 relay module is low-level triggered: IN at 0 V or at 3.3 V both energise the
relay, only a floating IN releases it. Driven directly from GPIO10, the relay was on while the firmware ran
and clicked on every reset (test T-E11, failed). The NPN stage pulls IN to GND only while GPIO10 is high and
leaves it floating otherwise.

**Why the 10 kΩ pull-down.** During reset and boot GPIO10 floats. The 10 kΩ holds the base at 0 V, so the
transistor stays off and the relay released. Verified for power-up, RST, RST held, BOOT+RST and flashing
(T-E07).

## Lock side: 12 V

```
adapter + ──┬──────► relay COM ═[relay]═ relay NO ──┬──► solenoid +
            │                                       │      1N4007 (cathode / stripe here)
         100 µF +                                   │
            │                                       │
adapter − ──┴───────────────────────────────────────┴──► solenoid −
```

| # | From | To | Note |
|---|---|---|---|
| 10 | adapter + (red) | relay COM | middle terminal on this module |
| 11 | relay NO | solenoid + | left terminal on this module |
| 12 | solenoid − | adapter − (black) | |
| 13 | 1N4007 | across the solenoid | cathode (stripe) to solenoid +, anode to solenoid − |
| 14 | 100 µF 25 V electrolytic | across adapter + and − | long leg to +, striped side to − |
| — | relay NC | — | not connected (right terminal on this module) |

- **Flyback diode:** clamps the coil voltage when the relay opens. Reversed, it shorts the 12 V supply as soon as
  the relay closes.
- **Capacitor:** local reservoir on the 12 V line while the solenoid switches. Reversed, an electrolytic can
  overheat.
- **Fail-secure:** the solenoid opens only while powered. With the controller unplugged, booting, in reset, or
  with the 12 V removed, the lock stays locked (T-E08). The solenoid drew about 0.9 A while open, within the
  adapter's 1 A rating.
- **No fuse** is fitted on the 12 V side.

## Wiring rules

1. Do not connect the adapter − to the ESP32 ground.
2. Adapter lead extensions must be **soldered** and covered with heat-shrink. A twisted-only joint under
   heat-shrink gave no contact (0 V at the breadboard, solenoid did not move; found and fixed on 2026-12-17).
3. Wire with everything unpowered. Plug in the 12 V adapter last and only for tests or the demo.

## Checks before power-on

With a multimeter, nothing powered:

| Measure | Expected |
|---|---|
| ESP32 `5V` to `G` | not 0 Ω |
| Adapter + to adapter − | not 0 Ω |
| ESP32 `G` to transistor emitter | about 0 Ω |
| Transistor collector to relay IN | about 0 Ω |
| ESP32 `10` to transistor base | about 1 kΩ |

Then, USB only (no 12 V): the relay must stay released on power-up and on RST, and switch for 3 s on an unlock.
Then with 12 V: adapter + to − about 12 V at the board; the lock opens for 3 s on an unlock and stays locked
with USB unplugged, on boot and on RST.
