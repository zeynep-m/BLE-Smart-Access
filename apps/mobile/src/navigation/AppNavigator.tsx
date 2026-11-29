import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { HomeScreen } from "../screens/HomeScreen";
import { AccessHistoryScreen } from "../screens/AccessHistoryScreen";
import { SettingsScreen } from "../screens/SettingsScreen";
import { HelpScreen } from "../screens/HelpScreen";
import { LoginScreen } from "../screens/LoginScreen";

export type RootStackParamList = {
  Login: undefined;
  Home: undefined;
  AccessHistory: undefined;
  Settings: undefined;
  Help: undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();

export function AppNavigator() {
  return (
    <Stack.Navigator>
      <Stack.Screen
        name="Login"
        component={LoginScreen}
        options={{ headerShown: false }}
      />
      <Stack.Screen
        name="Home"
        component={HomeScreen}
        options={{ title: "Smart Access" }}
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
  );
}
