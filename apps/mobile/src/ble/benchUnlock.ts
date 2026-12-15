import { Platform } from "react-native";

// Unlock is offered only in builds made for the bench door (EXPO_PUBLIC_ENABLE_BENCH_UNLOCK=true, iOS).
// Same check as useDoorDiscovery, which keeps its own copy for its tests.
export function isBenchUnlockEnabled(): boolean {
  return Platform.OS === "ios" && process.env.EXPO_PUBLIC_ENABLE_BENCH_UNLOCK === "true";
}
