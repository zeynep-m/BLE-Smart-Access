# Mobile app

React Native iOS client scaffolded with Expo and TypeScript. Mobile sign-in
calls the backend authentication API and stores its access and refresh tokens
with Expo SecureStore.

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

The app icon and splash screen are configured in `app.json`; changes require a
new native build. If an iOS project already exists, its native assets must be
updated separately or regenerated before building.

SW-T18 adds the iOS Bluetooth usage description and permission-state helper.
SW-T19–SW-T21 provide scanning, connection, and identifier helpers.

The BLE config plugin adds the iOS Bluetooth usage description during
prebuild. The app observes `BleManager` state rather than treating Bluetooth
as guaranteed: `PoweredOn` enables BLE actions, while denied, powered-off, or
unsupported states remain non-blocking and can be explained by the Home UI.

The Home screen scans for 10 seconds when it is focused, the app is in the
foreground, and Bluetooth is powered on. It stops scanning when the screen
loses focus, the app backgrounds, Bluetooth becomes unavailable, or the scan
completes. Scan again starts a fresh scan. Only advertisements with a valid
door identifier are displayed; names and identifiers are unverified and
results may be stale after the scan. Bluetooth and scan failures are shown.

The scanner filters advertisements by the shared access service UUID and
reports each valid device once per scan. Selecting a result stops scanning,
connects, discovers services, checks that the status matches the advertised
identifier and is ready, and reads a challenge. The app does not retain that
challenge; a future unlock flow must read a fresh one. The connection is closed
on request, when Home loses focus, when the app backgrounds, or when Bluetooth
becomes unavailable. Errors are displayed, and a failed disconnect can be
retried. Cancelling interrupts pending service discovery and reads, and requests
native disconnection even while connecting. If cleanup cannot be confirmed,
scanning stays blocked and the user can retry disconnecting. This does not check
assigned doors or access rights, authenticate the
device, or unlock a door. Unlocking requires credential and firmware integration
still in progress.

Access History loads the signed-in user's records from `/me/access-logs`.
Credential decisions and door events are labeled separately; a credential grant
does not confirm that a door opened. Records are paginated, and the result filter
applies only to loaded records. Receipt-derived times are labeled as received
times rather than access times; reconstructed door times are estimates.

SW-T20 connects to a discovered device with a 5-second timeout, discovers its
GATT services and characteristics before use, and exposes explicit cleanup for
the connection. It does not send credentials or open a door.

SW-T21 reads the logical door `bleId` from the advertisement manufacturer data
and validates the device-status payload, including matching its `door_ble_id`
to the advertised value, before reading a fresh challenge. The identifier is
for matching the physical advertisement to the connected device only; it is
not proof of authorization.

Settings displays the signed-in account and provides Help and logout. The
biometric, notification, haptics, reduce motion, and automatic opening controls
are disabled because those features are not implemented. Device connection
status and administrator contact are not available on the Settings screen yet.

## Development commands

From this directory:

```sh
npm install
npm run start
npm run ios
npm run typecheck
npm run test:auth
npm run test:history
npm run test:ble
npm run test:settings
```

The authentication and BLE tests use Node.js 22.18 or newer for TypeScript type stripping.

## Backend sign-in

Copy `.env.example` to `.env` and set `EXPO_PUBLIC_API_BASE_URL` to the backend
API root, including `/api/v1`. The example points to `localhost` for an iOS
simulator running on the same Mac. A physical device must use a backend URL
reachable from that device over HTTPS. Restart Expo after changing the value.
This public URL is bundled into the app; do not put credentials or secrets in
`EXPO_PUBLIC_*` variables.

The app stores mobile refresh tokens with SecureStore, refreshes the session
when it starts or an authenticated history request receives a 401, and revokes
the session through `/auth/logout` when the user logs out. Refresh tokens are
single-use: if a refresh is interrupted or its
outcome cannot be confirmed, the app clears the local session and asks the user
to sign in again instead of retrying the token. Failures before a refresh starts
are shown with a retry option.

`npm run ios` requires macOS with Xcode configured. The Expo development
server can also be used with an iOS simulator or a development device.
BLE behavior must be validated on a physical BLE-capable device; the iOS
simulator cannot provide a real door-device test.
