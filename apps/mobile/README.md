# Mobile app

React Native iOS client scaffolded with Expo and TypeScript. SW-T16 contains
the application entry point and navigation shell only; authentication, BLE,
API, and Keychain behavior belong to later tasks.

## Toolchain

- Expo SDK 54
- React Native 0.81
- TypeScript
- React Navigation native stack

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
