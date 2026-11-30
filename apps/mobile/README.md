# Mobile app

React Native iOS client scaffolded with Expo and TypeScript. SW-T16 contains
the application entry point and navigation shell only; authentication, BLE,
API, and Keychain behavior belong to later tasks.

## Toolchain

- Expo SDK 54
- React Native 0.81
- TypeScript
- React Navigation native stack
- `react-native-ble-plx` for BLE central-mode GATT access

## BLE library decision (SW-T15)

The mobile app uses `react-native-ble-plx` because it supports the BLE central
operations required by the shared contract: service discovery, characteristic
read/write, notifications, connection lifecycle, and MTU negotiation.

This is a native module, so it requires an Expo development build or a
prebuilt iOS project. It is not supported by Expo Go. The BLE service and
characteristic UUIDs, payloads, retry rules, and security boundaries remain
defined in [the shared BLE contract](../../contracts/ble/ble-contract.md).

SW-T18 adds the iOS Bluetooth usage description and permission-state helper.
SW-T19–SW-T21 will implement scanning, connection, and identifier handling.

The BLE config plugin adds the iOS Bluetooth usage description during
prebuild. The app observes `BleManager` state rather than treating Bluetooth
as guaranteed: `PoweredOn` enables BLE actions, while denied, powered-off, or
unsupported states remain non-blocking and can be explained by the Home UI.

The SW-T19 scanner filters advertisements by the shared access service UUID,
reports each device once per scan, and returns a cleanup function that stops
the active scan. It does not treat a device name or BLE identifier as proof of
authorization.

SW-T20 connects to a discovered device with a 5-second timeout, discovers its
GATT services and characteristics before use, and exposes explicit cleanup for
the connection. It does not send credentials or open a door.

SW-T21 reads the logical door `bleId` from the advertisement manufacturer data
and validates the device-status payload, including matching its `door_ble_id`
to the advertised value, before reading a fresh challenge. The identifier is
for matching the physical advertisement to the connected device only; it is
not proof of authorization.

## Development commands

From this directory:

```sh
npm install
npm run start
npm run ios
npm run typecheck
```

`npm run ios` requires macOS with Xcode configured. The Expo development
server can also be used with an iOS simulator or a development device.
BLE behavior must be validated on a physical BLE-capable device; the iOS
simulator cannot provide a real door-device test.
