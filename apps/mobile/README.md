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

### Dependency advisories

`package.json` overrides raise vulnerable transitive packages to patched
versions within the major versions Expo SDK 54 expects: PostCSS (under
`@expo/metro-config`), `cross-spawn`, `node-forge`, `terser` and `ws`. iOS and
Android JavaScript bundles export with these overrides; revisit them when
upgrading Expo and remove any that the new SDK already satisfies.

`npm audit` still reports advisories that cannot be fixed without breaking
changes. They affect development tooling rather than the app bundle:

- `tar` 7 (used by `@expo/cli`) and `image-size` 1 (used by Metro) are only
  patched in new major versions; overriding them would change APIs those tools
  call.
- The remaining moderate advisories (including `glob` and `minimatch`) require
  Expo SDK 58 / React Native 0.89.

Do not run `npm audit fix --force`, and review `npm audit fix` output: it can
install a second, nested copy of React Native and Metro.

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
challenge; every unlock attempt reads a fresh one. The connection is closed
on request, when Home loses focus, when the app backgrounds, or when Bluetooth
becomes unavailable. Errors are displayed, and a failed disconnect can be
retried. Cancelling interrupts pending service discovery and reads, and requests
native disconnection even while connecting. If cleanup cannot be confirmed,
scanning stays blocked and the user can retry disconnecting. Discovery and
connection do not check access rights or authenticate the device.

An experimental unlock flow is disabled by default. For an approved iOS
tabletop test only, set `EXPO_PUBLIC_ENABLE_BENCH_UNLOCK=true` in the local
`.env` and restart Expo. Do not enable it for an installed door. With the flag
on, Home shows the unlock controls without a warning banner, and Help describes
the connect-and-unlock step; with it off, Home shows a one-line "not available in
this build" note. The unlock flow checks the
connected door's status and a fresh challenge, asks the authenticated backend
for a credential, and sends it only after response notifications are reported
enabled and the reported MTU can hold the response. A timeout, disconnect,
write error, or ambiguous response after sending is shown as an unknown outcome;
the app never retries anything after the write has started. Before that, the
credential request alone is retried (SW-T40) with the same `requestId` and
challenge after a network error, a timeout, `5xx` or `429`: up to 3 attempts
(0.5 s and 1.5 s apart, `Retry-After` honoured), at most 30 s after the
challenge was read, and not after the BLE connection or its notifications fail.
The backend answers a retry with the credential it already issued, so a lost
response no longer means waiting a minute. If no attempt reached the server,
the outcome is "Connection needed": the phone must be online to get a door key
(ADR-0003, nothing is stored on the phone for offline use). If a Bluetooth write is still pending when
the outcome becomes unknown, another attempt or connection is blocked until the
write settles, including during app Bluetooth cleanup. If it never finishes,
stop testing and check the door. On iOS, terminal outcomes are announced
for VoiceOver when Home is focused and the app is in the foreground. A new
connection waits for any in-progress unlock to settle and clears the previous result. Credentials and challenges are
not stored or logged. The backend can block another issuance while the previous
credential is outstanding, even after a confirmed unlock (a retry of the same
attempt is the exception). Until device log sync
is available, this can mean waiting for the credential to expire (currently
about a minute).

On 2026-12-06, one iPhone tabletop test using the private HTTPS backend reported
"Device reported unlock", and the relay was observed pulsing and turning off.
A second test with an account without permission reported "Access denied", with
no relay pulse observed. The solenoid was disconnected, so these tests did not
test a lock or door. The user confirmed that the device ran the newer PR #87
commit (`d245ee6`); the negotiated MTU was not recorded. These attempts do not
validate disconnects, ambiguous outcomes, timer race conditions, or behavior
across devices.

After integrating the connection cancellation fix, the tester reported that
the iPhone cancelled a connection and returned to scanning, then connected and
disconnected successfully. One subsequent authorized unlock reported
"Device reported unlock"; the observer saw the relay pulse and turn off. The
solenoid remained disconnected. The firmware version and MTU for this repeat
were not confirmed.

On the same day the team ran several more unlocks from this app on an iPhone 13,
with the 12 V solenoid both connected and disconnected; with it connected, a
granted unlock retracted the bolt for 3 s. The door log (firmware `f79d009`) of
three granted runs shows a negotiated MTU of 256, a 243-byte request received
complete, and the `granted` notification sent 20 to 30 ms after the request
arrived. From pressing Unlock, the door sent `granted` after 410 to 1050 ms;
without the tester's pause between connecting and pressing Unlock, the door-side
time from connection to `granted` was about 1.1 to 1.7 s. This leaves out the iOS
connection setup and the notification reaching the phone, and the phone-side
latency was not recorded.
Details and the log excerpt: [bench-unlock-test-results.md](bench-unlock-test-results.md).
### Measuring unlock latency (SW-T42)

After each bench unlock the result card shows one line such as
`Timing: end-to-end 1540 ms = connect 900 ms + unlock 640 ms (key 120 ms, door 370 ms, MTU 256).`
and the app logs the same numbers as `[SW-T42] unlock timing {...}`. The fields are:

- `connect`: from pressing Connect until the door is connected and its status
  and a challenge were read (BLE connection and GATT discovery);
- `unlock`: from pressing Unlock until the door's result notification arrives;
- `key`: the `POST /access/credentials` request (backend + CE), with the number
  of tries when SW-T40 retried it;
- `door`: from starting the BLE write until the door's `unlock_result`. The
  firmware sends `granted` only after it has switched the relay on, so for a
  granted result this ends at the hardware unlock signal;
- `MTU`: the MTU iOS reported for this connection, read before the request is
  sent (OQ-7). It is missing if the unlock stopped before that check.

The project target is under 2 s from BLE discovery to the unlock signal.
Report `end-to-end` (connect + unlock) against it: it starts when Connect is
pressed on a door the scan has already found and ends at the door's unlock
signal. It leaves out the scan until the door's advertisement is first seen
and the time the tester takes between pressing Connect and Unlock; note both
when reporting. Report `unlock` alone for a phone that is already connected. Record
each run (phone model, build, firmware commit, backend URL, distance, result),
for example 20 granted runs, and report the median and the slowest run. A run
that ends `unknown` or `denied` is reported separately, not as a fast success.

Access History loads the signed-in user's records from `/me/access-logs`.
Credential decisions and door events are labeled separately; a credential grant
does not confirm that a door opened. Records are paginated, and the result filter
applies only to loaded records. Receipt-derived times are labeled as received
times rather than access times; reconstructed door times are estimates.

SW-T20 connects to a discovered device with a 5-second timeout, discovers its
GATT services and characteristics before use, and exposes explicit cleanup for
the connection. Credential presentation is disabled by default.

SW-T21 reads the logical door `bleId` from the advertisement manufacturer data
and validates the device-status payload, including matching its `door_ble_id`
to the advertised value, before reading a fresh challenge. The identifier is
for matching the physical advertisement to the connected device only; it is
not proof of authorization.

Settings displays the signed-in account, connection status, Help and logout.
Leaving Home still disconnects the door: Settings shows disconnect progress or
cleanup errors rather than assuming it disconnected. Haptics are off by default
and can be enabled in Settings; the preference is stored on the device.
Connection results and terminal unlock outcomes provide haptic feedback while
Home is active, without treating an unknown outcome as a successful unlock.
The haptics native module requires a new development build on an existing
installation. Loading indicators follow the phone's Reduce Motion accessibility
setting.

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
