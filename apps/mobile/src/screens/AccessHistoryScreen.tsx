import { StyleSheet, Text, View } from "react-native";

export function AccessHistoryScreen() {
  return (
    <View style={styles.container}>
      <Text style={styles.title}>Access history</Text>
      <Text style={styles.description}>
        Access events will appear here once the backend integration is
        implemented.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    gap: 12,
    justifyContent: "center",
    padding: 24,
  },
  title: {
    fontSize: 24,
    fontWeight: "700",
  },
  description: {
    color: "#4b5563",
    fontSize: 16,
  },
});
