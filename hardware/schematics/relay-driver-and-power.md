# Relay driver and power distribution (EEE-T5, EEE-T6)

Status: design and simulation complete. Values marked *assumed* are design values and must be replaced by measurements during hardware testing. Full document: `EEE-T5-T6_Relay_Driver_and_Power_Design.docx`.

## Relay driver (EEE-T5)

- 12 V solenoid lock switched by a single-channel relay module (JQC3F-05VDC-C relay, 5 V coil), driven by one ESP32-C3 GPIO (proposed: GPIO3).
- Coil side supplied from the 5 V rail. Contact side carries only the 12 V lock circuit: adapter, fuse, relay COM–NO, solenoid.
- Relay wired normally-open: when the relay is released, the solenoid is de-energised and the door stays locked (fail-secure).
- Flyback diode (1N4007 type, part number to be verified) across the solenoid terminals, reverse-biased in normal operation.

### Simulation (Falstad)

Assumed load 24 Ω and 50 mH (solenoid not yet measured). Analytical steady-state current 0.5 A, time constant L/R ≈ 2.1 ms. With the diode the switch-off voltage is clamped to about one diode drop; without it the spike is much larger and time-step dependent (qualitative only). The ideal switch does not model the real relay.

- With flyback diode: `falstad-with-flyback.png` ([open model](https://www.falstad.com/circuit/circuitjs.html?ctz=DwYwlgTgBAZgvAIgIwKgFwM6IAwDpsEECsqYIiSeATAVQOx0DM2AHFQGwCcndqIARoiLZUAB0EJhqAG4QhqALaYhAUwC0SFAD4AUFCjBpUAB6JO7KEjoXzUZgBZU8ZO1QB3ZyKgKAhsekUVAgA9Lr6wG4mZhYOluzYdtiOsDghYQYYUS4JsVT2OUlOqVCiFGl6BpGmCPRUifZ2NPVFCCKhFcDQ1YxNsfY9zSmtqHI1ju3hVYj9dX0sBcme5eEANln28-VQRJyzhUNeKzj4JFBkxRijKGepEwYA5lm2VhYbltYtbekRTxYvUHkEi9PstKlkdnV-hDBks7j9qlQiDEkgC6HtFrdvlMakj3hZocCDqD4YhAXiAbjCbCsVkyblcQ4QXCACa0-Lkun7JbeAD2iGZKhgPgAris0MSeVAVAA7RCuKAYUoIdgYhDGRhiVLpcKiKABYYK8g1L4VHV6xAaw3HFjE4I83TAYLgCC6IA))
- Without flyback diode: `falstad-without-flyback.png` ([open model](https://www.falstad.com/circuit/circuitjs.html?ctz=DwYwlgTgBAZgvAIgIwKgFwM6IAwDpsEECsqYIiSeATAVQOx0DM2AHFQGwCcndqIARoiLZUAB0EJhqAG4QhqALaYhAUwC0SFAD4AUFCjBpUAB6JO7KEjoXzUZgBZU8ZO1QB3ZyKgKAhsekUVAgA9Lr6wG4mZhYOluzYdtiOsDghYQYYUS4JsVT2OUlOqVCiFGl6BpGmCPRUifZ2NPVFCCKhFcDQ1YxNsfY9zSmtqHI1ju3hVYj9dX0sBcme5eEANln28-VQRJyzhUNeKzj4JFBkxRijKGdmuEicbBv2mkQs5uws6lRBEwYA5llbFYLBtLNYWm10hFARZgVA8glgRDlpUsjs6nD0YMlr9odUqEQYkl4XQ9otUripjVCWCLFikQcUXjEAjafCaQycVCqazcjSHMjcQB7KAqAB2iFcUAwpQQ7HJCGMjDEqXS4VEUACw2l5BqkIq6s1iGVOuOLCZwSFumAwXAEF0QA))

### Relay module observations

3-pin header (IN, GND, VCC). No optocoupler or logic-level jumper identified; the driver stage appears to be a single transistor (component markings unreadable, so this is an observation, not a verified analysis). Galvanic isolation exists between coil and contacts, but not between the ESP32-C3 and the module input. With the module on 5 V: IN floating gave no actuation, IN to 3.3 V gave audible actuation, IN to GND also gave clicks, so the input polarity is still unknown. Photos: `relay-module-top.png`, `relay-module-bottom.png`.

### Planned fail-secure behaviour

| GPIO3 state | Relay | Solenoid | Door |
|---|---|---|---|
| Boot / reset / undefined | Released (to be verified) | De-energised | Locked |
| Authorised unlock command | Energised (short pulse) | Energised | Unlocked |
| Power loss | Released | De-energised | Locked |

## Power distribution (EEE-T6)

- Single 12 V DC adapter, 2 A rated (24 W), ±1% line / ±3% load regulation.
- After a fuse, the 12 V rail feeds (a) the lock branch (relay COM–NO, solenoid, flyback diode) and (b) an LM2596 buck module (HW-411) set to 5.0 V.
- 5 V rail supplies the relay coil and the 5 V pin of the ESP32-C3 Super Mini; its on-board regulator provides 3.3 V. Common ground.
- 12 V → 5 V (not 12 V → 3.3 V) because the relay module needs 5 V.
- Do not power the 5 V pin from the buck converter while the board is on USB; disconnect the buck converter when programming.

Diagram: `power-distribution.png`

### Power budget

| Load | Rail | Current | Basis / status |
|---|---|---|---|
| Solenoid lock | 12 V | 1.0 A | Assumed; to be measured during a short actuation pulse |
| Relay coil (JQC3F-05VDC-C) | 5 V | ≈ 71 mA | Calculated: 5 V / 70 Ω (relay datasheet) |
| Relay module overhead | 5 V | 20 mA | Assumed allowance |
| ESP32-C3 Super Mini (BLE active) | 5 V pin | 500 mA | Supply-capability allowance from the ESP32-C3 datasheet, not a measurement |
| Two status LEDs | 3.3 V | 2 × 10 mA | Design target |
| Buzzer | 3.3 V / 5 V | 30 mA | Assumed allowance |
| 12 V adapter capacity | 12 V | 2 A | Adapter label |

Worst case: 5 V rail ≈ 641 mA (≈ 3.2 W) → buck input ≈ 0.36 A at an assumed 75% efficiency → ≈ 1.36 A total during actuation, against a proposed 1.6 A limit (80% of 2 A); margin ≈ 0.24 A. Reconsider the adapter if the measured solenoid current exceeds ≈ 1.2 A.

## Verification plan (implementation phase)

1. Determine the relay input polarity by driving GPIO3 from firmware.
2. Verify that the relay stays released during ESP32-C3 boot and reset (lock disconnected).
3. Set the buck output to 5.0 V with a multimeter before connecting loads; check under load.
4. Measure the solenoid current and the 12 V rail voltage during actuation.
5. Measure quiescent and BLE-active current of the 5 V branch and the buck module temperature rise.
6. Select the fuse rating and 12 V rail capacitor after the solenoid current is known; verify the relay contact DC rating.
