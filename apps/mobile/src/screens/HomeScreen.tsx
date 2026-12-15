import { useIsFocused } from "@react-navigation/native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, AppState, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { State } from "react-native-ble-plx";
import { useDoorDiscovery, type UnlockMeasurement } from "../ble/useDoorDiscovery";
import type { UnlockOutcome } from "../ble/unlock";
import { ProgressIndicator } from "../components/ProgressIndicator";
import { useMobileFeedback } from "../components/MobileFeedbackProvider";
import type { RootStackParamList } from "../navigation/AppNavigator";

type Props = NativeStackScreenProps<RootStackParamList, "Home">;

function bluetoothMessage(state: State): { title: string; detail: string } {
  switch (state) {
    case State.PoweredOn:
      return { title: "Bluetooth on", detail: "Bluetooth is ready." };
    case State.PoweredOff:
      return { title: "Bluetooth off", detail: "Turn on Bluetooth to search for doors." };
    case State.Unauthorized:
      return { title: "Bluetooth access denied", detail: "Allow Bluetooth access for this app in iOS Settings." };
    case State.Unsupported:
      return { title: "Bluetooth unavailable", detail: "This device does not support Bluetooth Low Energy." };
    case State.Resetting:
      return { title: "Bluetooth restarting", detail: "Waiting for Bluetooth to become available." };
    default:
      return { title: "Checking Bluetooth", detail: "Waiting for Bluetooth status." };
  }
}

// SW-T42 bench measurement: one line a tester can photograph or copy into the latency table.
export function timingText(m: UnlockMeasurement): string {
  const ms = (value: number | null) => (value === null ? "n/a" : `${value} ms`);
  // End to end = connect + unlock: from pressing Connect on a discovered door to the door's unlock signal,
  // without the time the tester takes between the two presses.
  const endToEnd = m.connectMs === null ? null : m.connectMs + m.totalMs;
  return `Timing: end-to-end ${ms(endToEnd)} = connect ${ms(m.connectMs)} + unlock ${ms(m.totalMs)}` +
    ` (key ${ms(m.credentialMs)}${m.credentialAttempts > 1 ? `, ${m.credentialAttempts} tries` : ""}` +
    `, door ${ms(m.resultMs)}${m.mtu == null ? "" : `, MTU ${m.mtu}`}).`;
}

function unlockTitle(kind: UnlockOutcome["kind"] | "working"): string {
  switch (kind) {
    case "working": return "Unlocking…";
    case "granted": return "Device reported unlock";
    case "denied": return "Access denied";
    case "unknown": return "Outcome unknown";
    case "error": return "Unlock unavailable";
    case "offline": return "Connection needed";
  }
}

export function HomeScreen({ navigation, route }: Props) {
  const { setConnection, playFeedback } = useMobileFeedback();
  const {
    bluetoothState, bluetoothError, discovery, connection, connectDoor, disconnectDoor, scanAgain,
    unlockEnabled, unlockBusy, unlockState, unlockDoor,
  } = useDoorDiscovery(setConnection);
  const isFocused = useIsFocused();
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const announced = useRef<UnlockOutcome | null>(null);
  const previousConnection = useRef(connection.status);
  const unlockFeedbackSent = useRef(false);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => setForeground(state === "active"));
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    const previous = previousConnection.current;
    previousConnection.current = connection.status;
    if (!isFocused || !foreground || previous === connection.status) return;
    if (connection.status === "connected" || (connection.status === "idle" && previous === "disconnecting")) {
      playFeedback("success");
    } else if (connection.status === "error" || connection.status === "cleanup-error") {
      playFeedback("error");
    }
  }, [connection.status, foreground, isFocused, playFeedback]);

  useEffect(() => {
    if (!unlockState || unlockState.kind === "working") {
      unlockFeedbackSent.current = false;
      return;
    }
    if (unlockFeedbackSent.current) return;
    unlockFeedbackSent.current = true;
    if (!isFocused || !foreground) return;
    playFeedback(unlockState.kind === "granted" ? "success" :
      unlockState.kind === "unknown" ? "warning" : "error");
  }, [unlockState, foreground, isFocused, playFeedback]);

  useEffect(() => {
    if (Platform.OS !== "ios" || !isFocused || !foreground || !unlockState ||
        unlockState.kind === "working" || announced.current === unlockState) return;
    announced.current = unlockState;
    AccessibilityInfo.announceForAccessibility(`${unlockTitle(unlockState.kind)}. ${unlockState.message}`);
  }, [foreground, isFocused, unlockState]);

  const bluetooth = bluetoothMessage(bluetoothState);
  const ready = bluetoothState === State.PoweredOn && !bluetoothError;
  const canScan = connection.status === "idle" || connection.status === "error";
  const canConnect = canScan && !unlockBusy;
  const status = bluetoothError ?? (!ready ? bluetooth.detail :
    discovery.error ?? (discovery.status === "scanning"
      ? "Searching for access devices…"
      : discovery.status === "complete"
        ? discovery.doors.length ? "Scan complete." : "No compatible devices found in this scan."
        : canScan ? "Preparing to scan…" : "Scanning paused while connected."));

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.header}>
        <View>
          <Text style={styles.eyebrow}>WELCOME</Text>
          <Text style={styles.title}>
            {route.params.user.fullName.trim().split(/\s+/)[0] || route.params.user.email}
          </Text>
        </View>
        <View style={styles.bluetoothChip} accessibilityLabel={bluetoothError ? "Bluetooth error" : bluetooth.title}>
          <View style={[styles.statusDot, !ready && styles.statusDotOff]} />
          <Text style={styles.bluetoothText}>{bluetoothError ? "Bluetooth error" : bluetooth.title}</Text>
        </View>
      </View>

      <View style={styles.notice}>
        <Text style={styles.noticeTitle}>{unlockEnabled ? "Bench testing only" : "Door unlocking is not available yet"}</Text>
        <Text style={styles.noticeText}>
          {unlockEnabled ? "Use only with the approved tabletop test setup. Connecting does not verify access." :
            "Connecting does not verify access or open a door."}
        </Text>
      </View>

      {unlockState && (
        <View style={styles.connectionCard} accessibilityLiveRegion="polite">
          <Text style={styles.connectionTitle}>
            {unlockTitle(unlockState.kind)}
          </Text>
          <Text style={styles.connectionDetail}>{unlockState.message}</Text>
          {"measurement" in unlockState && unlockState.measurement && (
            <Text style={styles.connectionDetail}>{timingText(unlockState.measurement)}</Text>
          )}
        </View>
      )}

      {connection.status !== "idle" && (
        <View style={styles.connectionCard} accessibilityLiveRegion="polite">
          <Text style={styles.connectionTitle}>
            {connection.status === "connecting" ? `Connecting to door ${connection.door?.doorBleId}…` :
              connection.status === "connected" ? `Connected to door ${connection.door?.doorBleId}` :
              connection.status === "disconnecting" ? "Disconnecting…" : "Connection failed"}
          </Text>
          <Text style={styles.connectionDetail}>
            {connection.error ?? (connection.status === "connected"
              ? unlockEnabled ? "Ready to request access for the tabletop test." : "Device status checked. Unlocking is not available."
              : "Please wait.")}
          </Text>
          {unlockEnabled && connection.status === "connected" && (
            <Pressable onPress={unlockDoor} accessibilityRole="button"
              disabled={unlockBusy}
              accessibilityState={{ disabled: unlockBusy }}
              style={styles.scanButton}>
              <Text style={styles.scanButtonText}>{unlockBusy ? "Request in progress" : "Unlock test device"}</Text>
            </Pressable>
          )}
          {(connection.status === "connecting" || connection.status === "connected" || connection.status === "cleanup-error") && (
            <Pressable onPress={disconnectDoor} accessibilityRole="button" style={styles.scanButton}>
              <Text style={styles.scanButtonText}>{connection.status === "connecting" ? "Cancel" : connection.status === "cleanup-error" ? "Retry disconnect" : "Disconnect"}</Text>
            </Pressable>
          )}
        </View>
      )}

      <View style={styles.scanArea}>
        <View style={[styles.scanRing, ready && styles.scanRingReady]}>
          {ready && discovery.status === "scanning" && <ProgressIndicator label="Searching for access devices" />}
          <Text style={styles.scanLabel}>{ready ? "Door discovery" : bluetooth.title}</Text>
        </View>
        <Text style={styles.scanStatus} accessibilityLiveRegion="polite">{status}</Text>
        {ready && canScan && discovery.status !== "scanning" && (
          <Pressable accessibilityRole="button" onPress={scanAgain} style={styles.scanButton}>
            <Text style={styles.scanButtonText}>Scan again</Text>
          </Pressable>
        )}
      </View>

      <View style={styles.nearbyHeader}>
        <Text style={styles.sectionTitle}>Discovered devices</Text>
        <Text style={styles.sectionCount}>{discovery.doors.length} found</Text>
      </View>
      <Text style={styles.disclaimer}>
        Results are from the current or last scan and may no longer be nearby. Advertised identifiers and names are not proof of identity or authorization.
      </Text>
      {canScan && unlockBusy && (
        <Text style={styles.disclaimer}>Wait for the unlock result before connecting to another device.</Text>
      )}
      {discovery.doors.map((door) => (
        <Pressable key={door.deviceId} style={styles.doorCard} onPress={() => connectDoor(door)}
          disabled={!ready || !canConnect} accessibilityRole="button"
          accessibilityLabel={`Connect to door ${door.doorBleId}`}
          accessibilityState={{ disabled: !ready || !canConnect }}>
          <View style={styles.doorIcon}><Text style={styles.doorIconText}>▢</Text></View>
          <View style={styles.doorCardText}>
            <Text style={styles.doorCardName}>Door {door.doorBleId}</Text>
            {door.name && <Text style={styles.doorCardDetail} numberOfLines={1}>{door.name}</Text>}
            <Text style={styles.doorCardDetail}>Tap to connect</Text>
          </View>
        </Pressable>
      ))}

      <Pressable onPress={() => navigation.navigate("AccessHistory")} style={styles.howLink} accessibilityRole="button">
        <Text style={styles.howText}>Access history</Text>
      </Pressable>
      <Pressable onPress={() => navigation.navigate("Help")} style={styles.howLink} accessibilityRole="button">
        <Text style={styles.howText}>How it works</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#0E0B16" },
  content: { paddingHorizontal: 20, paddingTop: 24, paddingBottom: 40 },
  header: { alignItems: "center", flexDirection: "row", justifyContent: "space-between" },
  eyebrow: { color: "#A78BFA", fontSize: 11, fontWeight: "800", letterSpacing: 1.4 },
  title: { color: "#E5E7EB", fontSize: 30, fontWeight: "800", marginTop: 3 },
  bluetoothChip: { alignItems: "center", borderRadius: 999, borderWidth: 1, borderColor: "#2A2438", backgroundColor: "#181423", flexDirection: "row", minHeight: 40, paddingHorizontal: 12 },
  statusDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: "#34D399", marginRight: 7 },
  statusDotOff: { backgroundColor: "#9CA3AF" },
  bluetoothText: { color: "#E5E7EB", fontSize: 12, fontWeight: "700" },
  notice: { borderRadius: 14, borderWidth: 1, borderColor: "#6B5325", backgroundColor: "#2A2415", marginTop: 18, padding: 14 },
  noticeTitle: { color: "#FBBF24", fontSize: 13, fontWeight: "800" },
  noticeText: { color: "#D1D5DB", fontSize: 12, marginTop: 5 },
  connectionCard: { borderRadius: 14, borderWidth: 1, borderColor: "#4C3D76", backgroundColor: "#181423", marginTop: 16, padding: 14 },
  connectionTitle: { color: "#E5E7EB", fontSize: 14, fontWeight: "800" },
  connectionDetail: { color: "#D1D5DB", fontSize: 12, marginTop: 5 },
  scanArea: { alignItems: "center", paddingVertical: 24 },
  scanRing: { width: 200, height: 200, borderRadius: 100, borderWidth: 4, borderColor: "#9CA3AF", alignItems: "center", justifyContent: "center", backgroundColor: "#181423", padding: 18 },
  scanRingReady: { borderColor: "#22D3EE" },
  scanLabel: { color: "#E5E7EB", fontSize: 15, fontWeight: "800", textAlign: "center", marginTop: 10 },
  scanStatus: { color: "#D1D5DB", fontSize: 13, marginTop: 14, textAlign: "center" },
  scanButton: { minHeight: 48, minWidth: 120, alignItems: "center", justifyContent: "center", marginTop: 14, borderRadius: 12, borderWidth: 1, borderColor: "#7C3AED" },
  scanButtonText: { color: "#E5E7EB", fontWeight: "800" },
  nearbyHeader: { alignItems: "center", flexDirection: "row", justifyContent: "space-between", marginBottom: 8 },
  sectionTitle: { color: "#E5E7EB", fontSize: 16, fontWeight: "800" },
  sectionCount: { color: "#9CA3AF", fontSize: 12 },
  disclaimer: { color: "#9CA3AF", fontSize: 12, lineHeight: 18 },
  doorCard: { alignItems: "center", borderRadius: 14, borderWidth: 1, borderColor: "#2A2438", backgroundColor: "#181423", flexDirection: "row", marginTop: 8, minHeight: 72, paddingHorizontal: 12 },
  doorIcon: { width: 42, height: 42, borderRadius: 21, alignItems: "center", justifyContent: "center", backgroundColor: "#232034" },
  doorIconText: { color: "#A78BFA", fontSize: 18 },
  doorCardText: { flex: 1, marginLeft: 12 },
  doorCardName: { color: "#E5E7EB", fontSize: 15, fontWeight: "800" },
  doorCardDetail: { color: "#9CA3AF", fontSize: 12, marginTop: 4 },
  howLink: { minHeight: 48, alignItems: "center", justifyContent: "center", marginTop: 8 },
  howText: { color: "#A78BFA", fontSize: 13, fontWeight: "700" },
});
