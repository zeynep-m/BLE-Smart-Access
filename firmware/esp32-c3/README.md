# ESP32-C3 firmware

BLE device and lock-control firmware. Document the board toolchain, flash, hardware test, and firmware test commands here when implementation begins.

## Toolchain

- Target: ESP32-C3
- Framework: ESP-IDF v5.5.3 (all EEE developers must use the same version)
- Language: C/C++
- Cryptography: mbedTLS (bundled with ESP-IDF) and the ESP32-C3 HMAC peripheral
- BLE host stack: NimBLE (proposed, to be confirmed after the first BLE test)

Verified on macOS: ESP-IDF v5.5.3 installed, the `hello_world` example built, flashed, and ran on the ESP32-C3 board. Windows setup has not been verified yet.

## Development commands

Run in every new terminal before using `idf.py` (path depends on where ESP-IDF is installed):

```
. $HOME/esp/esp-idf/export.sh
```

Build and flash (replace `<PORT>` with the board's serial port, e.g. `/dev/cu.usbmodem*` on macOS or `COMx` on Windows):

```
idf.py set-target esp32c3
idf.py build
idf.py -p <PORT> flash monitor
```

Exit the monitor with `Ctrl+]`.

## Troubleshooting

- `idf.py: command not found`: the ESP-IDF environment is not loaded in this terminal; run the export command above.
- Port busy (`Errno 35`): another serial monitor is still using the port; close it before flashing.
- Board stays in "waiting for download": press the board's reset button or reconnect USB.

## Status

The firmware project has not been created yet. Hardware test and firmware test commands will be added when implementation begins.
