import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { isBenchUnlockEnabled } from "../ble/benchUnlock";

export function HelpScreen() {
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.eyebrow}>SUPPORT</Text>
      <Text style={styles.title}>How it works</Text>

      {[
        ["1", "Turn on Bluetooth", "Keep Bluetooth enabled while you move to the door."],
        ["2", "Scan for devices", "Home searches for compatible access devices while the app is in use."],
        isBenchUnlockEnabled()
          ? ["3", "Connect and unlock", "Connect to the door, then tap Unlock. The door checks your access before it opens."]
          : ["3", "Unlocking is not available in this build", "A discovered device does not prove access or open a door."],
      ].map(([number, title, description]) => (
        <View key={number} style={styles.stepCard}>
          <View style={styles.stepNumber}><Text style={styles.stepNumberText}>{number}</Text></View>
          <View style={styles.stepText}>
            <Text style={styles.stepTitle}>{title}</Text>
            <Text style={styles.stepDescription}>{description}</Text>
          </View>
        </View>
      ))}

      <Text style={styles.sectionTitle}>Common problems</Text>
      <View style={styles.sectionCard}>
        <Text style={styles.problemTitle}>Bluetooth is off</Text>
        <Text style={styles.problemText}>Enable Bluetooth in iOS Settings, then return to Home.</Text>
        <View style={styles.divider} />
        <Text style={styles.problemTitle}>No devices found</Text>
        <Text style={styles.problemText}>Check that the access device is powered on, move closer, and scan again.</Text>
        <View style={styles.divider} />
        <Text style={styles.problemTitle}>Access is denied</Text>
        <Text style={styles.problemText}>Contact an administrator for help with access.</Text>
      </View>

      <Text style={styles.sectionTitle}>Administrator contact</Text>
      <View style={styles.contactCard}>
        <Text style={styles.contactName}>Facilities Administration</Text>
        <Text style={styles.contactDetail}>admin@example.com</Text>
        <Text style={styles.contactDetail}>+90 555 000 0000</Text>
      </View>

      <Pressable
        style={styles.secondaryButton}
        onPress={() => void Linking.openURL("mailto:admin@example.com")}
        accessibilityRole="button"
      >
        <Text style={styles.secondaryButtonText}>Contact administrator</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#0E0B16" },
  content: { paddingHorizontal: 20, paddingTop: 28, paddingBottom: 40 },
  eyebrow: { color: "#A78BFA", fontSize: 12, fontWeight: "800", letterSpacing: 1.4 },
  title: { color: "#E5E7EB", fontSize: 30, fontWeight: "800", marginTop: 4, marginBottom: 20 },
  stepCard: { flexDirection: "row", alignItems: "center", borderRadius: 16, borderWidth: 1, borderColor: "#2A2438", backgroundColor: "#181423", padding: 16, marginBottom: 10 },
  stepNumber: { width: 40, height: 40, borderRadius: 20, backgroundColor: "#7C3AED", alignItems: "center", justifyContent: "center" },
  stepNumberText: { color: "#FFFFFF", fontWeight: "800" },
  stepText: { flex: 1, marginLeft: 12 },
  stepTitle: { color: "#E5E7EB", fontSize: 15, fontWeight: "700" },
  stepDescription: { color: "#9CA3AF", fontSize: 13, marginTop: 4 },
  sectionTitle: { color: "#9CA3AF", fontSize: 12, fontWeight: "800", letterSpacing: 1, marginTop: 16, marginBottom: 8 },
  sectionCard: { borderRadius: 16, borderWidth: 1, borderColor: "#2A2438", backgroundColor: "#181423", padding: 16 },
  problemTitle: { color: "#E5E7EB", fontSize: 15, fontWeight: "700" },
  problemText: { color: "#9CA3AF", fontSize: 13, marginTop: 5, marginBottom: 4 },
  divider: { height: 1, backgroundColor: "#2A2438", marginVertical: 12 },
  contactCard: { borderRadius: 16, borderWidth: 1, borderColor: "#2A2438", backgroundColor: "#181423", padding: 16 },
  contactName: { color: "#E5E7EB", fontSize: 16, fontWeight: "800" },
  contactDetail: { color: "#A78BFA", fontSize: 14, marginTop: 6 },
  secondaryButton: { minHeight: 48, borderRadius: 12, borderWidth: 1, borderColor: "#7C3AED", alignItems: "center", justifyContent: "center", marginTop: 12 },
  secondaryButtonText: { color: "#A78BFA", fontSize: 15, fontWeight: "800" },
});
