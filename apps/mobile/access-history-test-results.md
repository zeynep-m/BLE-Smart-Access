# Mobile access history test results

Date: 2026-12-06

## Automated checks

- `npm run typecheck`: passed.
- `npm run test:history`: 9 tests passed.
- `npm run test:settings`: 2 tests passed.

## Physical iPhone

Using an existing signed development build and the team backend, the tester
reported successful sign-in with a test account, access-history records,
filters and details, Settings and its disabled controls, and logout.

Bluetooth was enabled and the app discovered a nearby test ESP32 with the
expected BLE ID. Discovery and ID matching do not authenticate the device.

## Not tested

- iOS simulator: the available Mac and Xcode do not meet the React Native iOS
  build requirements.
- Door authentication, unlocking or the end-to-end hardware pipeline.
