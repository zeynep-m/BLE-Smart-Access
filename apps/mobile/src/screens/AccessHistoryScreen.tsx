import { useMemo, useState } from "react";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { RootStackParamList } from "../navigation/AppNavigator";

type Props = NativeStackScreenProps<RootStackParamList, "AccessHistory">;

type AccessResult = "granted" | "denied";
type ResultFilter = "all" | AccessResult;

type AccessRecord = {
  id: string;
  doorId: string;
  doorName: string;
  location: string;
  day: string;
  time: string;
  result: AccessResult;
  denialReason?: string;
};

const records: AccessRecord[] = [
  {
    id: "E-000812",
    doorId: "D-104",
    doorName: "Main entrance",
    location: "Building A, Floor 1",
    day: "20 November 2026",
    time: "22:41:07",
    result: "granted",
  },
  {
    id: "E-000811",
    doorId: "D-210",
    doorName: "Server room",
    location: "Building A, Floor 2",
    day: "20 November 2026",
    time: "22:38:52",
    result: "denied",
    denialReason: "Your current permission does not allow access to this door.",
  },
  {
    id: "E-000810",
    doorId: "D-017",
    doorName: "Storage",
    location: "Building B, Basement",
    day: "20 November 2026",
    time: "22:30:15",
    result: "granted",
  },
  {
    id: "E-000809",
    doorId: "D-104",
    doorName: "Main entrance",
    location: "Building A, Floor 1",
    day: "20 November 2026",
    time: "21:58:03",
    result: "granted",
  },
];

export function AccessHistoryScreen({ navigation }: Props) {
  const [filter, setFilter] = useState<ResultFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const filteredRecords = useMemo(
    () => filter === "all" ? records : records.filter((record) => record.result === filter),
    [filter],
  );

  const groupedRecords = useMemo(() => {
    const groups = new Map<string, AccessRecord[]>();
    filteredRecords.forEach((record) => {
      groups.set(record.day, [...(groups.get(record.day) ?? []), record]);
    });
    return Array.from(groups.entries());
  }, [filteredRecords]);

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.header}>
        <Text style={styles.eyebrow}>ACTIVITY</Text>
        <Text style={styles.title}>Access history</Text>
        <Text style={styles.subtitle}>Demo data only. Access history is not connected yet.</Text>
      </View>

      <View style={styles.summaryRow}>
        <View style={styles.summaryCard}>
          <Text style={styles.summaryValue}>982</Text>
          <Text style={styles.summaryLabel}>Granted today</Text>
        </View>
        <View style={styles.summaryCard}>
          <Text style={styles.summaryValue}>64</Text>
          <Text style={styles.summaryLabel}>Denied today</Text>
        </View>
      </View>

      <View style={styles.filterRow}>
        {(["all", "granted", "denied"] as ResultFilter[]).map((item) => (
          <Pressable
            key={item}
            onPress={() => setFilter(item)}
            style={[styles.filter, filter === item && styles.filterActive]}
          >
            <Text style={[styles.filterText, filter === item && styles.filterTextActive]}>
              {item === "all" ? "All" : item === "granted" ? "Granted" : "Denied"}
            </Text>
          </Pressable>
        ))}
      </View>

      {filteredRecords.length === 0 ? (
        <View style={styles.emptyState}>
          <Text style={styles.emptyTitle}>No access records</Text>
          <Text style={styles.emptyDescription}>Try another result filter.</Text>
        </View>
      ) : (
        groupedRecords.map(([day, dayRecords]) => (
          <View key={day}>
            <Text style={styles.dayHeading}>{day}</Text>
            {dayRecords.map((record) => {
              const selected = selectedId === record.id;
              return (
                <Pressable
                  key={record.id}
                  onPress={() => setSelectedId(selected ? null : record.id)}
                  style={[styles.recordCard, selected && styles.recordCardSelected]}
                  accessibilityRole="button"
                  accessibilityLabel={`${record.result} ${record.doorName} at ${record.time}`}
                >
                  <View style={styles.recordTopRow}>
                    <View>
                      <Text style={styles.doorName}>{record.doorName}</Text>
                      <Text style={styles.doorId}>{record.doorId}</Text>
                    </View>
                    <View style={[styles.badge, record.result === "granted" ? styles.granted : styles.denied]}>
                      <Text style={styles.badgeText}>{record.result}</Text>
                    </View>
                  </View>
                  <Text style={styles.timestamp}>{record.time}</Text>

                  {selected && (
                    <View style={styles.details}>
                      <View style={styles.detailRow}>
                        <Text style={styles.detailLabel}>Record ID</Text>
                        <Text style={styles.detailValue}>{record.id}</Text>
                      </View>
                      <View style={styles.detailRow}>
                        <Text style={styles.detailLabel}>Location</Text>
                        <Text style={styles.detailValue}>{record.location}</Text>
                      </View>
                      {record.denialReason && (
                        <View style={styles.detailRow}>
                          <Text style={styles.detailLabel}>Reason</Text>
                          <Text style={styles.detailValue}>{record.denialReason}</Text>
                        </View>
                      )}
                      {record.result === "denied" && (
                        <Pressable
                          style={styles.helpLink}
                          onPress={() => navigation.navigate("Help")}
                          accessibilityRole="button"
                        >
                          <Text style={styles.helpLinkText}>Get help</Text>
                        </Pressable>
                      )}
                    </View>
                  )}
                </Pressable>
              );
            })}
          </View>
        ))
      )}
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
  subtitle: {
    color: "#9CA3AF",
    fontSize: 15,
    marginTop: 6,
  },
  summaryRow: {
    flexDirection: "row",
    gap: 12,
    marginBottom: 18,
  },
  summaryCard: {
    flex: 1,
    minHeight: 96,
    justifyContent: "center",
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#2A2438",
    backgroundColor: "#181423",
    paddingHorizontal: 16,
  },
  summaryValue: {
    color: "#E5E7EB",
    fontSize: 24,
    fontWeight: "800",
  },
  summaryLabel: {
    color: "#9CA3AF",
    fontSize: 12,
    marginTop: 5,
  },
  filterRow: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 14,
  },
  filter: {
    borderRadius: 999,
    borderWidth: 1,
    borderColor: "#2A2438",
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  filterActive: {
    borderColor: "#6e96ff",
    backgroundColor: "#181423",
  },
  filterText: {
    color: "#9CA3AF",
    fontSize: 13,
    fontWeight: "700",
  },
  filterTextActive: {
    color: "#ffffff",
  },
  dayHeading: {
    color: "#9CA3AF",
    fontSize: 12,
    fontWeight: "800",
    letterSpacing: 0.8,
    marginBottom: 8,
  },
  recordCard: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#2A2438",
    backgroundColor: "#181423",
    marginBottom: 10,
    padding: 16,
  },
  recordCardSelected: {
    borderColor: "#7C3AED",
  },
  recordTopRow: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
  },
  doorName: {
    color: "#E5E7EB",
    fontSize: 16,
    fontWeight: "700",
  },
  doorId: {
    color: "#A78BFA",
    fontFamily: "monospace",
    fontSize: 13,
    marginTop: 3,
  },
  badge: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  granted: {
    backgroundColor: "#155e4a",
  },
  denied: {
    backgroundColor: "#6b2937",
  },
  badgeText: {
    color: "#ffffff",
    fontSize: 11,
    fontWeight: "800",
    textTransform: "capitalize",
  },
  timestamp: {
    color: "#9CA3AF",
    fontFamily: "monospace",
    fontSize: 13,
    marginTop: 12,
  },
  details: {
    borderTopWidth: 1,
    borderTopColor: "#2A2438",
    marginTop: 12,
    paddingTop: 10,
  },
  detailRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 6,
  },
  detailLabel: {
    color: "#9CA3AF",
    fontSize: 12,
  },
  detailValue: {
    color: "#E5E7EB",
    fontSize: 12,
  },
  helpLink: {
    alignItems: "center",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#7C3AED",
    marginTop: 12,
    minHeight: 48,
    justifyContent: "center",
  },
  helpLinkText: {
    color: "#A78BFA",
    fontSize: 13,
    fontWeight: "800",
  },
  emptyState: {
    alignItems: "center",
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#2A2438",
    backgroundColor: "#181423",
    padding: 28,
  },
  emptyTitle: {
    color: "#E5E7EB",
    fontSize: 16,
    fontWeight: "800",
  },
  emptyDescription: {
    color: "#9CA3AF",
    marginTop: 6,
  },
});
