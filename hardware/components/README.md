# Components

Bill of materials of the door device as tested (EEE-T14). Wiring is in [schematics](../schematics/README.md).
Values are the ones on the parts or measured on the bench; nothing here is a datasheet claim unless linked.

## Bill of materials

| Qty | Part | Used as | Notes |
|---|---|---|---|
| 2 | ESP32-C3 Super Mini, 4 MB embedded flash (chip revision v0.4) | Door controller | Demo board and spare board. The spare board has NVS and flash encryption enabled (EEE-T13) |
| 1 | HW-307 1-channel relay module, relay JQC-3F-05VDC-C | Switches the lock | 5 V coil supply, **low-level triggered**; red LED = power, green LED = relay on |
| 1 | 2N2222A NPN transistor | Relay driver | Pinout used: E-B-C |
| 1 | 1 kΩ resistor | Base resistor | GPIO10 to base |
| 1 | 10 kΩ resistor | Base pull-down | Keeps the relay off during reset and boot |
| 1 | 1N4007 diode | Flyback diode | Across the solenoid, cathode to + |
| 1 | 100 µF 25 V electrolytic capacitor | 12 V supply capacitor | Across the adapter output, polarity marked |
| 1 | 12 V cabinet solenoid lock, 2-pin | Lock | No rating label; about 0.9 A measured while open; fail-secure (opens only while powered) |
| 1 | 12 V DC 1 A adapter, "LED DRIVER" ALN-1201, centre positive | Lock supply only | 12.3–12.4 V measured unloaded; red lead = + |
| 1 | USB-C cable | Controller and relay module supply (5 V) | From the laptop during tests |
| — | Breadboard / perfboard, jumper wires, pin headers, heat-shrink | Assembly | Adapter lead extensions soldered |

Not fitted: fuse on the 12 V side, door-position sensor, status LED or buzzer (none is used by the firmware).

## Selection notes

- **ESP32-C3:** BLE and Wi-Fi in one chip, supported by ESP-IDF (NimBLE, mbedTLS), and eFuse-based security
  features used in EEE-T13 (HMAC key for NVS encryption, flash encryption). One GPIO is enough for the lock.
- **Relay module instead of a bare relay:** ready-made coil driver and terminals. Because it is low-level
  triggered and a 3.3 V output cannot release it, an NPN stage was added (test T-E11 failed without it, T-E07
  passed with it).
- **Relay instead of a MOSFET for the lock:** keeps the 12 V circuit fully separate from the controller (no
  common ground). A logic-level MOSFET driver would be smaller and silent; not evaluated on the bench.
- **Adapter rating:** 1 A against about 0.9 A measured solenoid current leaves little margin. A 12 V supply
  with a higher current rating is recommended for a permanent installation.

## References

- ESP32-C3 datasheet (Espressif):
  <https://www.espressif.com/sites/default/files/documentation/esp32-c3_datasheet_en.pdf>
- Measured values: [door device test results](../../docs/door-device-test-results.md)
