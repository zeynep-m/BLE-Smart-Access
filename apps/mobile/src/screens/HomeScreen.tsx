import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Button, StyleSheet, Text, View } from "react-native";
import type { RootStackParamList } from "../navigation/AppNavigator";

type Props = NativeStackScreenProps<RootStackParamList, "Home">;

export function HomeScreen({ navigation }: Props) {
  return (
    <View style={styles.container}>
      <Text style={styles.title}>Ready to access</Text>
      <Text style={styles.description}>
        BLE access and authentication will be connected in later tasks.
      </Text>
      <View style={styles.actions}>
        <Button
          title="View access history"
          onPress={() => navigation.navigate("AccessHistory")}
        />
        <Button
          title="Settings"
          onPress={() => navigation.navigate("Settings")}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    gap: 16,
    justifyContent: "center",
    padding: 24,
  },
  title: {
    fontSize: 28,
    fontWeight: "700",
  },
  description: {
    color: "#4b5563",
    fontSize: 16,
  },
  actions: {
    gap: 12,
  },
});
