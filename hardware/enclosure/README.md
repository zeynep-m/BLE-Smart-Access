# Enclosure

Mounting and assembly of the door device (EEE-T14). Circuit in [schematics](../schematics/README.md), parts in
[components](../components/README.md).

## Current assembly (bench prototype)

The device used for the tests and the demo is a **bench prototype**. It is not in an enclosure and not
installed on a door.

- Driver stage (2N2222A, 1 kΩ, 10 kΩ) and the 12 V connections (diode, capacitor, adapter leads) on a
  solderless breadboard.
- ESP32-C3 wired to the breadboard with female jumper wires (not plugged into the breadboard: that gave wrong
  connections on 2026-12-04).
- Relay module and solenoid lock on the bench, connected with jumper wires; the 12 V wires go to the relay's
  screw terminals.
- 12 V adapter leads extended with soldered, heat-shrunk joints (a twisted-only joint gave no contact on
  2026-12-17).
- Controller powered over USB from a laptop.

No soldering of the driver stage was needed for the demo; all bench tests (T-E01 to T-E12) were run on this
assembly.

## Known weak points of the bench assembly

- Breadboard contacts: the transistor legs touched once and switched the relay on (2026-12-06). Keep the legs
  apart and check the relay stays off after moving the board.
- Jumper wires can come loose when the set-up is carried. Tape them down before a demo.
- Exposed 12 V metal (diode legs, adapter joints) must be covered.

## For a permanent installation (future work, not built)

- Move the driver stage to a soldered perfboard; connect the ESP32-C3 through pin headers and a socket so the
  board can be replaced.
- Separate the 12 V wiring from the low-voltage side inside the enclosure, with strain relief on the adapter
  and lock cables.
- Place the controller on the protected (inside) side of the door so it cannot be reached to short the relay
  contacts from outside.
- Keep the ESP32-C3 PCB antenna away from metal parts of the door and enclosure; re-check RSSI after mounting.
- Leave the USB-C port reachable for re-flashing.
- Add a fuse on the 12 V side and use a supply with more margin than 1 A (solenoid about 0.9 A).
