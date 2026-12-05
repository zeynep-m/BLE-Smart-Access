import { useEffect, useRef, useState } from "react";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { RootStackParamList } from "../navigation/AppNavigator";

type Props = NativeStackScreenProps<RootStackParamList, "Home">;
type UnlockState = "searching" | "inRange" | "confirming" | "opening" | "granted" | "denied" | "outOfRange" | "bluetoothOff" | "noInternet" | "noDoors";

const nearbyDoors = [
  { id: "D-210", name: "Server room", location: "Building A, Floor 2" },
  { id: "D-017", name: "Storage", location: "Building B, Basement" },
];

export function HomeScreen({ navigation, route }: Props) {
  const [unlockState, setUnlockState] = useState<UnlockState>("inRange");
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
  }, []);

  const cancelOpening = () => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
    setUnlockState("inRange");
  };

  const startUnlock = () => {
    setUnlockState("confirming");
  };

  const confirmUnlock = () => {
    setUnlockState("opening");
    timeoutRef.current = setTimeout(() => {
      setUnlockState("granted");
      timeoutRef.current = setTimeout(() => setUnlockState("inRange"), 5000);
    }, 900);
  };

  const stateContent = {
    searching: { ring: styles.ringSearching, label: "Looking for your door…", hint: "Searching nearby" },
    inRange: { ring: styles.ringInRange, label: "Hold to open", hint: "D-104 is in range" },
    confirming: { ring: styles.ringOpening, label: "Confirm identity", hint: "Face ID or fingerprint" },
    opening: { ring: styles.ringOpening, label: "Opening…", hint: "Verifying access" },
    granted: { ring: styles.ringGranted, label: "Door opened", hint: "Granted" },
    denied: { ring: styles.ringDenied, label: "Access denied", hint: "You don't have access to this door right now" },
    outOfRange: { ring: styles.ringOutOfRange, label: "Out of range", hint: "Move closer to the door" },
    bluetoothOff: { ring: styles.ringOutOfRange, label: "Bluetooth off", hint: "Turn on Bluetooth to search for doors" },
    noInternet: { ring: styles.ringOutOfRange, label: "Connection needed", hint: "Connection needed to verify your access" },
    noDoors: { ring: styles.ringOutOfRange, label: "No doors assigned", hint: "No doors assigned yet. Contact your administrator." },
  }[unlockState];

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.header}>
        <View>
          <Text style={styles.eyebrow}>GOOD MORNING</Text>
          <Text style={styles.title}>
            {route.params.user.fullName.trim().split(/\s+/)[0] || route.params.user.email}
          </Text>
        </View>
        <Pressable style={styles.bluetoothChip} onPress={() => setUnlockState((state) => state === "bluetoothOff" ? "inRange" : "bluetoothOff")} onLongPress={() => setUnlockState("noInternet")}><View style={[styles.statusDot, unlockState === "bluetoothOff" && styles.statusDotOff]} /><Text style={styles.bluetoothText}>{unlockState === "bluetoothOff" ? "Bluetooth off" : "Bluetooth on"}</Text></Pressable>
      </View>

      <Pressable style={styles.expiringBanner} onLongPress={() => setUnlockState("noDoors")}>
        <Text style={styles.expiringIcon}>!</Text>
        <View style={styles.bannerText}><Text style={styles.bannerTitle}>Access is expiring soon</Text><Text style={styles.bannerDescription}>Main entrance expires in 7 days.</Text></View>
      </Pressable>

      <View style={styles.unlockArea}>
        <Text style={styles.nearDoorLabel}>NEAREST DOOR</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Hold to open Main entrance, door D-104"
          onLongPress={unlockState === "inRange" ? startUnlock : undefined}
          delayLongPress={500}
          onPress={() => unlockState === "granted" || unlockState === "denied" ? setUnlockState("inRange") : undefined}
          style={[styles.unlockRing, stateContent.ring]}
        >
          <View style={styles.unlockInner}>
            <Text style={styles.unlockIcon}>{unlockState === "granted" ? "✓" : unlockState === "denied" ? "!" : "▢"}</Text>
            <Text style={styles.unlockLabel}>{stateContent.label}</Text>
          </View>
        </Pressable>
        <Text style={styles.doorName}>Main entrance</Text>
        <Text style={styles.doorId}>D-104 · Building A, Floor 1</Text>
        <Text style={styles.unlockHint}>{stateContent.hint}</Text>

        {unlockState === "confirming" && (
          <>
            <Pressable style={styles.cancelButton} onPress={confirmUnlock}>
              <Text style={styles.cancelText}>Confirm identity</Text>
            </Pressable>
            <Pressable style={styles.cancelButton} onPress={cancelOpening}>
              <Text style={styles.cancelText}>Cancel</Text>
            </Pressable>
          </>
        )}
        {unlockState === "opening" && (
          <Pressable style={styles.cancelButton} onPress={cancelOpening}>
            <Text style={styles.cancelText}>Cancel</Text>
          </Pressable>
        )}
        {unlockState === "granted" && (
          <Pressable style={styles.cancelButton} onPress={() => setUnlockState("inRange")}>
            <Text style={styles.cancelText}>Dismiss</Text>
          </Pressable>
        )}
        {unlockState === "denied" && <Pressable style={styles.helpLink} onPress={() => navigation.navigate("AccessHistory")}><Text style={styles.helpLinkText}>See details · Get help</Text></Pressable>}
        {(unlockState === "outOfRange" || unlockState === "bluetoothOff" || unlockState === "noInternet" || unlockState === "noDoors") && (
          <Pressable
            style={styles.cancelButton}
            onPress={() => unlockState === "noInternet" ? setUnlockState("searching") : setUnlockState("inRange")}
          ><Text style={styles.cancelText}>{unlockState === "noInternet" ? "Retry" : "Try again"}</Text></Pressable>
        )}
      </View>

      <View style={styles.nearbyHeader}><Text style={styles.sectionTitle}>Nearby and recent</Text><Text style={styles.sectionCount}>2 doors</Text></View>
      {nearbyDoors.map((door, index) => (
        <Pressable key={door.id} style={styles.doorCard} onPress={() => setUnlockState(index === 0 ? "outOfRange" : "denied")}>
          <View style={styles.doorIcon}><Text style={styles.doorIconText}>▢</Text></View>
          <View style={styles.doorCardText}><Text style={styles.doorCardName}>{door.name}</Text><Text style={styles.doorCardLocation}>{door.id} · {door.location}</Text></View>
          <Text style={styles.chevron}>›</Text>
        </Pressable>
      ))}

      <Pressable onPress={() => navigation.navigate("Help")} style={styles.howLink}><Text style={styles.howText}>How it works</Text></Pressable>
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
  expiringBanner: { alignItems: "center", borderRadius: 14, borderWidth: 1, borderColor: "#6B5325", backgroundColor: "#2A2415", flexDirection: "row", marginTop: 18, padding: 12 },
  expiringIcon: { width: 32, height: 32, borderRadius: 16, backgroundColor: "#FBBF24", color: "#181423", textAlign: "center", textAlignVertical: "center", fontWeight: "900" },
  bannerText: { flex: 1, marginLeft: 10 },
  bannerTitle: { color: "#FBBF24", fontSize: 13, fontWeight: "800" },
  bannerDescription: { color: "#D1D5DB", fontSize: 12, marginTop: 3 },
  unlockArea: { alignItems: "center", paddingVertical: 24 },
  nearDoorLabel: { color: "#9CA3AF", fontSize: 11, fontWeight: "800", letterSpacing: 1.2, marginBottom: 12 },
  unlockRing: { width: 200, height: 200, borderRadius: 100, borderWidth: 4, alignItems: "center", justifyContent: "center" },
  ringSearching: { borderColor: "#9CA3AF" },
  ringInRange: { borderColor: "#22D3EE", backgroundColor: "rgba(124,58,237,.12)" },
  ringOpening: { borderColor: "#A78BFA", backgroundColor: "rgba(124,58,237,.18)" },
  ringGranted: { borderColor: "#34D399", backgroundColor: "rgba(52,211,153,.12)" },
  ringDenied: { borderColor: "#F87171", backgroundColor: "rgba(248,113,113,.10)" },
  ringOutOfRange: { borderColor: "#9CA3AF", backgroundColor: "rgba(156,163,175,.10)" },
  unlockInner: { width: 168, height: 168, borderRadius: 84, alignItems: "center", justifyContent: "center", backgroundColor: "#181423" },
  unlockIcon: { color: "#E5E7EB", fontSize: 30, fontWeight: "800", marginBottom: 8 },
  unlockLabel: { color: "#E5E7EB", fontSize: 15, fontWeight: "800", textAlign: "center", paddingHorizontal: 14 },
  doorName: { color: "#E5E7EB", fontSize: 20, fontWeight: "800", marginTop: 14 },
  doorId: { color: "#A78BFA", fontFamily: "monospace", fontSize: 13, marginTop: 4 },
  unlockHint: { color: "#9CA3AF", fontSize: 13, marginTop: 8 },
  cancelButton: { minHeight: 48, minWidth: 120, alignItems: "center", justifyContent: "center", marginTop: 10, borderRadius: 12, borderWidth: 1, borderColor: "#2A2438" },
  cancelText: { color: "#E5E7EB", fontWeight: "800" },
  helpLink: { minHeight: 48, alignItems: "center", justifyContent: "center", marginTop: 8 },
  helpLinkText: { color: "#A78BFA", fontWeight: "800" },
  nearbyHeader: { alignItems: "center", flexDirection: "row", justifyContent: "space-between", marginBottom: 8 },
  sectionTitle: { color: "#E5E7EB", fontSize: 16, fontWeight: "800" },
  sectionCount: { color: "#9CA3AF", fontSize: 12 },
  doorCard: { alignItems: "center", borderRadius: 14, borderWidth: 1, borderColor: "#2A2438", backgroundColor: "#181423", flexDirection: "row", marginTop: 8, minHeight: 72, paddingHorizontal: 12 },
  doorIcon: { width: 42, height: 42, borderRadius: 21, alignItems: "center", justifyContent: "center", backgroundColor: "#232034" },
  doorIconText: { color: "#A78BFA", fontSize: 18 },
  doorCardText: { flex: 1, marginLeft: 12 },
  doorCardName: { color: "#E5E7EB", fontSize: 15, fontWeight: "800" },
  doorCardLocation: { color: "#9CA3AF", fontFamily: "monospace", fontSize: 11, marginTop: 4 },
  chevron: { color: "#9CA3AF", fontSize: 28 },
  howLink: { minHeight: 48, alignItems: "center", justifyContent: "center", marginTop: 8 },
  howText: { color: "#A78BFA", fontSize: 13, fontWeight: "700" },
});
