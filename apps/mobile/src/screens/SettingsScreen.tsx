import { useState } from "react";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { useAuth } from "../auth/AuthProvider";
import { useMobileFeedback } from "../components/MobileFeedbackProvider";
import type { RootStackParamList } from "../navigation/AppNavigator";

type Props = NativeStackScreenProps<RootStackParamList, "Settings">;

export function SettingsScreen({ navigation }: Props) {
  const { user, signOut } = useAuth();
  const { connection, hapticsEnabled, hapticsReady, hapticsError, reloadHaptics, setHapticsEnabled } = useMobileFeedback();
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  const displayName = user?.fullName.trim() || user?.email || "Account";
  const initials = displayName
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
  const connectionDescription = connection.status === "unknown" ? "Checking Bluetooth connection…" :
    connection.status === "idle" ? "Not connected. Opening Settings disconnects the door." :
    connection.status === "connecting" ? "Connecting…" :
    connection.status === "connected" ? "Connected. The app disconnects when you leave Home." :
    connection.status === "disconnecting" ? "Disconnecting…" :
    connection.error ?? "Connection failed. Return to Home to try again.";

  const handleLogout = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    setLogoutError(null);
    try {
      await signOut();
    } catch (error) {
      setLogoutError(error instanceof Error ? error.message : "Unable to log out. Please try again.");
    } finally {
      setIsLoggingOut(false);
    }
  };

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.header}>
        <Text style={styles.eyebrow}>ACCOUNT</Text>
        <Text style={styles.title}>Settings</Text>
      </View>

      <View style={styles.profileCard}>
        <View style={styles.avatar}>
          <Text style={styles.avatarText}>{initials}</Text>
        </View>
        <View style={styles.profileText}>
          <Text style={styles.profileName}>{displayName}</Text>
          <Text style={styles.profileMeta}>{user?.role === "admin" ? "Administrator" : "Member"}</Text>
          <Text style={styles.profileEmail}>{user?.email}</Text>
        </View>
      </View>

      <Text style={styles.sectionTitle}>Device</Text>
      <View style={styles.sectionCard}>
        <View style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>BLE device</Text>
            <Text style={styles.rowDescription} accessibilityLiveRegion="polite">{connectionDescription}</Text>
          </View>
        </View>
      </View>

      <Text style={styles.sectionTitle}>Preferences</Text>
      <View style={styles.sectionCard}>
        <View style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>Haptics</Text>
            <Text style={styles.rowDescription}>Feedback for connection and unlock results.</Text>
          </View>
          <Switch value={hapticsEnabled} disabled={!hapticsReady} onValueChange={(value) => { void setHapticsEnabled(value); }}
            accessibilityLabel="Haptics" trackColor={{ false: "#334155", true: "#7C3AED" }} thumbColor="#ffffff" />
        </View>
        {hapticsError && <Text style={styles.logoutError} accessibilityLiveRegion="polite">{hapticsError}</Text>}
        {!hapticsReady && hapticsError && <Pressable onPress={reloadHaptics} accessibilityRole="button">
          <Text style={styles.howText}>Retry loading haptics preference</Text>
        </Pressable>}
        <View style={styles.divider} />
        <View style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>Reduce motion</Text>
            <Text style={styles.rowDescription}>Follows your phone's accessibility settings.</Text>
          </View>
        </View>
      </View>

      <Pressable
        style={styles.helpButton}
        onPress={() => navigation.navigate("Help")}
        accessibilityRole="button"
        accessibilityLabel="Open help"
      >
        <Text style={styles.helpButtonText}>Help</Text>
      </Pressable>

      {logoutError && <Text style={styles.logoutError}>{logoutError}</Text>}
      <Pressable
        style={[styles.logoutButton, isLoggingOut && styles.logoutButtonDisabled]}
        onPress={handleLogout}
        disabled={isLoggingOut}
        accessibilityRole="button"
        accessibilityState={{ disabled: isLoggingOut }}
      >
        <Text style={styles.logoutText}>{isLoggingOut ? "Signing out..." : "Log out"}</Text>
      </Pressable>

      <Text style={styles.version}>BLE Smart Access · 0.1.0</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: "#0E0B16",
  },
  content: {
    paddingHorizontal: 20,
    paddingTop: 28,
    paddingBottom: 40,
  },
  header: {
    marginBottom: 20,
  },
  eyebrow: {
    color: "#A78BFA",
    fontSize: 12,
    fontWeight: "800",
    letterSpacing: 1.4,
  },
  title: {
    color: "#E5E7EB",
    fontSize: 30,
    fontWeight: "800",
    marginTop: 4,
  },
  profileCard: {
    alignItems: "center",
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#2A2438",
    backgroundColor: "#181423",
    flexDirection: "row",
    marginBottom: 24,
    padding: 16,
  },
  avatar: {
    alignItems: "center",
    justifyContent: "center",
    width: 54,
    height: 54,
    borderRadius: 27,
    backgroundColor: "#7C3AED",
  },
  avatarText: {
    color: "#ffffff",
    fontSize: 16,
    fontWeight: "800",
  },
  profileText: {
    marginLeft: 14,
  },
  profileName: {
    color: "#E5E7EB",
    fontSize: 17,
    fontWeight: "800",
  },
  profileMeta: {
    color: "#A78BFA",
    fontSize: 12,
    marginTop: 3,
  },
  profileEmail: {
    color: "#9CA3AF",
    fontSize: 13,
    marginTop: 5,
  },
  sectionTitle: {
    color: "#9CA3AF",
    fontSize: 12,
    fontWeight: "800",
    letterSpacing: 1,
    marginBottom: 8,
  },
  sectionCard: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#2A2438",
    backgroundColor: "#181423",
    marginBottom: 22,
    paddingHorizontal: 16,
  },
  row: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    minHeight: 76,
  },
  rowText: {
    flex: 1,
    paddingRight: 12,
  },
  rowTitle: {
    color: "#E5E7EB",
    fontSize: 15,
    fontWeight: "700",
  },
  rowDescription: {
    color: "#9CA3AF",
    fontSize: 12,
    marginTop: 4,
  },
  divider: {
    height: 1,
    backgroundColor: "#2A2438",
  },
  helpButton: {
    alignItems: "center",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#7C3AED",
    backgroundColor: "#181423",
    marginBottom: 10,
    minHeight: 48,
    justifyContent: "center",
  },
  helpButtonText: {
    color: "#A78BFA",
    fontSize: 15,
    fontWeight: "800",
  },
  logoutButton: {
    alignItems: "center",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#7b3d4b",
    backgroundColor: "#2a1720",
    paddingVertical: 14,
  },
  logoutText: {
    color: "#fecaca",
    fontSize: 15,
    fontWeight: "800",
  },
  logoutButtonDisabled: {
    opacity: 0.7,
  },
  logoutError: {
    color: "#FCA5A5",
    fontSize: 13,
    marginBottom: 10,
  },
  howText: {
    color: "#A78BFA",
    fontWeight: "700",
    marginBottom: 12,
  },
  version: {
    color: "#9CA3AF",
    fontSize: 11,
    marginTop: 18,
    textAlign: "center",
  },
});
