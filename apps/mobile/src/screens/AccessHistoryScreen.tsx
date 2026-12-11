import { useCallback, useRef, useState } from "react";
import { useFocusEffect } from "@react-navigation/native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useAuth } from "../auth/AuthProvider";
import { ProgressIndicator } from "../components/ProgressIndicator";
import type { RootStackParamList } from "../navigation/AppNavigator";
import { fetchAccessPage, recordTime } from "./access-history";
import type { AccessRecord } from "./access-history";

type Props = NativeStackScreenProps<RootStackParamList, "AccessHistory">;
type ResultFilter = "all" | "GRANTED" | "DENIED";

export function AccessHistoryScreen({ navigation }: Props) {
  const { authenticatedGet } = useAuth();
  const [filter, setFilter] = useState<ResultFilter>("all");
  const [records, setRecords] = useState<AccessRecord[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);

  const load = useCallback(async (nextCursor: string | null) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setLoading(true);
    setError(null);
    try {
      const page = await fetchAccessPage(authenticatedGet, nextCursor, controller.signal);
      if (controller.signal.aborted) return;
      setRecords((previous) => nextCursor ? [...previous, ...page.data] : page.data);
      setCursor(page.nextCursor);
      setLoaded(true);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(failure instanceof Error ? failure.message : "Unable to load access history. Please try again.");
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setLoading(false);
      }
    }
  }, [authenticatedGet]);

  useFocusEffect(useCallback(() => {
    setRecords([]);
    setCursor(null);
    setSelectedId(null);
    setLoaded(false);
    void load(null);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [load]));

  const filtered = records.filter((record) => filter === "all" || record.decision === filter);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.header}>
        <Text style={styles.eyebrow}>ACTIVITY</Text>
        <Text style={styles.title}>Access history</Text>
        <Text style={styles.subtitle}>Credential decisions do not confirm that a door opened.</Text>
      </View>

      <View style={styles.filterRow}>
        {(["all", "GRANTED", "DENIED"] as ResultFilter[]).map((item) => (
          <Pressable
            key={item}
            accessibilityRole="button"
            accessibilityState={{ selected: filter === item }}
            onPress={() => setFilter(item)}
            style={[styles.filter, filter === item && styles.filterActive]}
          >
            <Text style={[styles.filterText, filter === item && styles.filterTextActive]}>
              {item === "all" ? "All" : item === "GRANTED" ? "Granted" : "Denied"}
            </Text>
          </Pressable>
        ))}
      </View>
      {cursor && <Text style={styles.subtitle}>Filters apply to loaded records. Load more to see older results.</Text>}

      {filtered.map((record) => {
        const selected = selectedId === record.id;
        const door = record.doorName || record.doorId || "Unknown door";
        const kind = record.source === "issuance" ? "Credential decision" : "Door event";
        return (
          <View key={record.id} style={[styles.recordCard, selected && styles.recordCardSelected]}>
            <Pressable
              onPress={() => setSelectedId(selected ? null : record.id)}
              accessibilityRole="button"
              accessibilityState={{ expanded: selected }}
              accessibilityLabel={`${kind}, ${record.decision.toLowerCase()}, ${door}, ${recordTime(record)}`}
            >
              <View style={styles.recordTopRow}>
                <View style={styles.recordHeading}>
                  <Text style={styles.doorName}>{door}</Text>
                  <Text style={styles.kind}>{kind}</Text>
                </View>
                <View style={[styles.badge, record.decision === "GRANTED" ? styles.granted : styles.denied]}>
                  <Text style={styles.badgeText}>{record.decision.toLowerCase()}</Text>
                </View>
              </View>
              <Text style={styles.timestamp}>{recordTime(record)}</Text>
            </Pressable>
            {selected && (
              <View style={styles.details}>
                <Text style={styles.detail}>Record ID: {record.id}</Text>
                {record.doorId && <Text style={styles.detail}>Door ID: {record.doorId}</Text>}
                <Text style={styles.detail}>Reason code: {record.reasonCode}</Text>
                {record.decision === "DENIED" && (
                  <Pressable style={styles.button} onPress={() => navigation.navigate("Help")} accessibilityRole="button">
                    <Text style={styles.buttonText}>Get help</Text>
                  </Pressable>
                )}
              </View>
            )}
          </View>
        );
      })}

      {loaded && filtered.length === 0 && !loading && (
        <Text style={styles.status}>
          {records.length === 0 ? "No access records yet." : "No matching records loaded."}
        </Text>
      )}
      {loading && (
        <View style={styles.loading}>
          <ProgressIndicator label="Loading access history" />
          <Text style={styles.status} accessible={false} accessibilityElementsHidden importantForAccessibility="no">
            Loading access history...
          </Text>
        </View>
      )}
      {error && <Text accessibilityRole="alert" style={styles.status}>{error}</Text>}
      {!loading && error && (
        <Pressable style={styles.button} accessibilityRole="button" onPress={() => void load(loaded ? cursor : null)}>
          <Text style={styles.buttonText}>Retry</Text>
        </Pressable>
      )}
      {!loading && !error && cursor && (
        <Pressable style={styles.button} accessibilityRole="button" onPress={() => void load(cursor)}>
          <Text style={styles.buttonText}>Load more</Text>
        </Pressable>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#0E0B16" },
  content: { paddingHorizontal: 20, paddingTop: 28, paddingBottom: 40 },
  header: { marginBottom: 20 },
  eyebrow: { color: "#A78BFA", fontSize: 12, fontWeight: "800", letterSpacing: 1.4 },
  title: { color: "#E5E7EB", fontSize: 30, fontWeight: "800", marginTop: 4 },
  subtitle: { color: "#9CA3AF", fontSize: 15, marginTop: 6, marginBottom: 12 },
  filterRow: { flexDirection: "row", gap: 8, marginBottom: 14 },
  filter: { borderRadius: 999, borderWidth: 1, borderColor: "#2A2438", paddingHorizontal: 14, paddingVertical: 8 },
  filterActive: { borderColor: "#6e96ff", backgroundColor: "#181423" },
  filterText: { color: "#9CA3AF", fontSize: 13, fontWeight: "700" },
  filterTextActive: { color: "#ffffff" },
  recordCard: { borderRadius: 16, borderWidth: 1, borderColor: "#2A2438", backgroundColor: "#181423", marginBottom: 10, padding: 16 },
  recordCardSelected: { borderColor: "#7C3AED" },
  recordTopRow: { alignItems: "center", flexDirection: "row", justifyContent: "space-between" },
  recordHeading: { flex: 1, marginRight: 8 },
  doorName: { color: "#E5E7EB", fontSize: 16, fontWeight: "700" },
  kind: { color: "#A78BFA", fontSize: 13, marginTop: 3 },
  badge: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 6 },
  granted: { backgroundColor: "#155e4a" },
  denied: { backgroundColor: "#6b2937" },
  badgeText: { color: "#ffffff", fontSize: 11, fontWeight: "800", textTransform: "capitalize" },
  timestamp: { color: "#9CA3AF", fontSize: 13, marginTop: 12 },
  details: { borderTopWidth: 1, borderTopColor: "#2A2438", marginTop: 12, paddingTop: 10 },
  detail: { color: "#E5E7EB", fontSize: 12, marginTop: 6 },
  button: { alignItems: "center", borderRadius: 10, borderWidth: 1, borderColor: "#7C3AED", marginTop: 12, minHeight: 48, justifyContent: "center" },
  buttonText: { color: "#A78BFA", fontSize: 13, fontWeight: "800" },
  status: { color: "#E5E7EB", textAlign: "center", marginVertical: 12 },
  loading: { alignItems: "center" },
});
