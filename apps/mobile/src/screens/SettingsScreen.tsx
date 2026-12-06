import { useState } from "react";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { useAuth } from "../auth/AuthProvider";
import type { RootStackParamList } from "../navigation/AppNavigator";

type Props = NativeStackScreenProps<RootStackParamList, "Settings">;

export function SettingsScreen({ navigation }: Props) {
  const { user, signOut } = useAuth();
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  const displayName = user?.fullName.trim() || user?.email || "Account";
  const initials = displayName
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");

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
            <Text style={styles.rowDescription}>Connection status is not available here yet.</Text>
          </View>
        </View>
        <View style={styles.divider} />
        <View style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>Biometric unlock</Text>
            <Text style={styles.rowDescription}>Face ID for app access is not available yet.</Text>
          </View>
          <Switch
            value={false}
            disabled
            accessibilityLabel="Biometric unlock"
            accessibilityHint="Not available yet."
            trackColor={{ false: "#334155", true: "#7C3AED" }}
            thumbColor="#ffffff"
          />
        </View>
      </View>

      <Text style={styles.sectionTitle}>Notifications</Text>
      <View style={styles.sectionCard}>
        <View style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>Access notifications</Text>
            <Text style={styles.rowDescription}>Access notifications are not available yet.</Text>
          </View>
          <Switch
            value={false}
            disabled
            accessibilityLabel="Access notifications"
            accessibilityHint="Not available yet."
            trackColor={{ false: "#334155", true: "#7C3AED" }}
            thumbColor="#ffffff"
          />
        </View>
      </View>

      <Text style={styles.sectionTitle}>Preferences</Text>
      <View style={styles.sectionCard}>
        <View style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>Haptics</Text>
            <Text style={styles.rowDescription}>Unlock feedback is not available yet.</Text>
          </View>
          <Switch value={false} disabled accessibilityLabel="Haptics" accessibilityHint="Not available yet." trackColor={{ false: "#334155", true: "#7C3AED" }} thumbColor="#ffffff" />
        </View>
        <View style={styles.divider} />
        <View style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>Reduce motion</Text>
            <Text style={styles.rowDescription}>This preference is not available yet.</Text>
          </View>
          <Switch value={false} disabled accessibilityLabel="Reduce motion" accessibilityHint="Not available yet." trackColor={{ false: "#334155", true: "#7C3AED" }} thumbColor="#ffffff" />
        </View>
        <View style={styles.divider} />
        <View style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>Open near a door</Text>
            <Text style={styles.rowDescription}>Automatic opening is not available yet.</Text>
          </View>
          <Switch value={false} disabled accessibilityLabel="Open near a door" accessibilityHint="Not available yet." trackColor={{ false: "#334155", true: "#7C3AED" }} thumbColor="#ffffff" />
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

      <Pressable
        style={[styles.helpButton, styles.helpButtonDisabled]}
        disabled
        accessibilityRole="button"
        accessibilityLabel="Contact administrator"
        accessibilityHint="Not available yet."
        accessibilityState={{ disabled: true }}
      >
        <Text style={[styles.helpButtonText, styles.helpButtonTextDisabled]}>Contact administrator (not available yet)</Text>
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
  helpButtonDisabled: {
    borderColor: "#2A2438",
  },
  helpButtonTextDisabled: {
    color: "#9CA3AF",
    textAlign: "center",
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
  version: {
    color: "#9CA3AF",
    fontSize: 11,
    marginTop: 18,
    textAlign: "center",
  },
});
