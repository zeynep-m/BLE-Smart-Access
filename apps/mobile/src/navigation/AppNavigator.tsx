import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { ProgressIndicator } from "../components/ProgressIndicator";
import { MobileFeedbackProvider } from "../components/MobileFeedbackProvider";
import { HomeScreen } from "../screens/HomeScreen";
import { AccessHistoryScreen } from "../screens/AccessHistoryScreen";
import { SettingsScreen } from "../screens/SettingsScreen";
import { HelpScreen } from "../screens/HelpScreen";
import { LoginScreen } from "../screens/LoginScreen";
import type { AuthenticatedUser } from "../auth/login";
import { useAuth } from "../auth/AuthProvider";

export type RootStackParamList = {
  Login: undefined;
  Home: { user: AuthenticatedUser };
  AccessHistory: undefined;
  Settings: undefined;
  Help: undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();

export function AppNavigator() {
  const { user, isRestoring, restoreError, retryRestore } = useAuth();

  if (isRestoring) {
    return (
      <View style={styles.statusScreen}>
        <ProgressIndicator label="Restoring your session" />
        <Text style={styles.statusText}>Restoring your session...</Text>
      </View>
    );
  }

  if (restoreError) {
    return (
      <View style={styles.statusScreen}>
        <Text style={styles.statusText}>{restoreError}</Text>
        <Pressable accessibilityRole="button" onPress={retryRestore} style={styles.retryButton}>
          <Text style={styles.retryButtonText}>Retry</Text>
        </Pressable>
      </View>
    );
  }

  if (!user) {
    return (
      <Stack.Navigator key="signed-out">
        <Stack.Screen name="Login" component={LoginScreen} options={{ headerShown: false }} />
      </Stack.Navigator>
    );
  }

  return (
    <MobileFeedbackProvider>
      <Stack.Navigator key="signed-in">
        <Stack.Screen
          name="Home"
          component={HomeScreen}
          initialParams={{ user }}
          options={({ navigation }) => ({
            title: "Smart Access",
            headerRight: () => (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open settings"
                onPress={() => navigation.navigate("Settings")}
                hitSlop={8}
              >
                <Text style={styles.settingsButton}>Settings</Text>
              </Pressable>
            ),
          })}
        />
        <Stack.Screen
          name="AccessHistory"
          component={AccessHistoryScreen}
          options={{ title: "Access History" }}
        />
        <Stack.Screen name="Settings" component={SettingsScreen} />
        <Stack.Screen
          name="Help"
          component={HelpScreen}
          options={{ title: "Help" }}
        />
      </Stack.Navigator>
    </MobileFeedbackProvider>
  );
}

const styles = StyleSheet.create({
  statusScreen: {
    alignItems: "center",
    backgroundColor: "#0E0B16",
    flex: 1,
    justifyContent: "center",
    padding: 24,
  },
  statusText: {
    color: "#E5E7EB",
    fontSize: 15,
    marginTop: 16,
    textAlign: "center",
  },
  retryButton: {
    alignItems: "center",
    borderColor: "#7C3AED",
    borderRadius: 12,
    borderWidth: 1,
    justifyContent: "center",
    marginTop: 20,
    minHeight: 48,
    minWidth: 120,
  },
  retryButtonText: {
    color: "#A78BFA",
    fontWeight: "800",
  },
  settingsButton: {
    color: "#7C3AED",
    fontWeight: "700",
  },
});
