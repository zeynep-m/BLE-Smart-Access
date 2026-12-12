import * as Haptics from "expo-haptics";
import * as SecureStore from "expo-secure-store";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { DoorConnectionState } from "../ble/doorConnection";

type ConnectionStatus = { status: DoorConnectionState["status"] | "unknown"; error: string | null };
type Feedback = "success" | "warning" | "error";
type MobileFeedback = {
  connection: ConnectionStatus;
  setConnection: (connection: ConnectionStatus) => void;
  hapticsEnabled: boolean;
  hapticsReady: boolean;
  hapticsError: string | null;
  reloadHaptics: () => void;
  setHapticsEnabled: (enabled: boolean) => Promise<void>;
  playFeedback: (feedback: Feedback) => void;
};

const KEY = "ble-smart-access.haptics-enabled";
const Context = createContext<MobileFeedback | null>(null);

export function MobileFeedbackProvider({ children }: { children: ReactNode }) {
  const [connection, setConnection] = useState<ConnectionStatus>({ status: "unknown", error: null });
  const [hapticsEnabled, setEnabled] = useState(false);
  const [hapticsReady, setReady] = useState(false);
  const [hapticsError, setError] = useState<string | null>(null);
  const [loadVersion, setLoadVersion] = useState(0);

  useEffect(() => {
    let active = true;
    setReady(false);
    setError(null);
    void SecureStore.getItemAsync(KEY).then((value) => {
      if (value !== null && value !== "true" && value !== "false") throw new Error("Invalid haptics preference");
      if (active) {
        setEnabled(value === "true");
        setReady(true);
      }
    }).catch((error: unknown) => {
      console.warn("Could not load haptics preference", error);
      if (active) setError("Could not load haptics preference. Try again.");
    });
    return () => { active = false; };
  }, [loadVersion]);

  const reloadHaptics = useCallback(() => setLoadVersion((version) => version + 1), []);
  const setHapticsEnabled = useCallback(async (enabled: boolean) => {
    setReady(false);
    setError(null);
    try {
      await SecureStore.setItemAsync(KEY, String(enabled));
      setEnabled(enabled);
    } catch (error) {
      console.warn("Could not save haptics preference", error);
      setError("Could not save haptics preference. Try again.");
    } finally {
      setReady(true);
    }
  }, []);

  const playFeedback = useCallback((feedback: Feedback) => {
    if (!hapticsEnabled || !hapticsReady) return;
    const type = feedback === "success" ? Haptics.NotificationFeedbackType.Success :
      feedback === "warning" ? Haptics.NotificationFeedbackType.Warning : Haptics.NotificationFeedbackType.Error;
    void Haptics.notificationAsync(type).catch((error: unknown) => {
      console.warn("Haptic feedback failed", error);
      setError("Haptic feedback is unavailable on this device.");
    });
  }, [hapticsEnabled, hapticsReady]);

  const value = useMemo(() => ({
    connection, setConnection, hapticsEnabled, hapticsReady, hapticsError,
    reloadHaptics, setHapticsEnabled, playFeedback,
  }), [connection, hapticsEnabled, hapticsReady, hapticsError, reloadHaptics, setHapticsEnabled, playFeedback]);

  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useMobileFeedback(): MobileFeedback {
  const value = useContext(Context);
  if (!value) throw new Error("MobileFeedbackProvider is missing");
  return value;
}
