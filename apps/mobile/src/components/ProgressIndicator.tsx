import { useEffect, useState } from "react";
import { AccessibilityInfo, ActivityIndicator, View } from "react-native";

export function ProgressIndicator({ label }: { label: string }) {
  const [reduceMotion, setReduceMotion] = useState(true);

  useEffect(() => {
    let active = true;
    let changed = false;
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", (enabled) => {
      if (!active) return;
      changed = true;
      setReduceMotion(enabled);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then(
      (enabled) => { if (active && !changed) setReduceMotion(enabled); },
      (error: unknown) => console.warn("Could not read Reduce Motion setting", error),
    );
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);

  if (reduceMotion) {
    return <View accessible accessibilityRole="progressbar" accessibilityLabel={label}
      accessibilityState={{ busy: true }}
      style={{ width: 20, height: 20, borderRadius: 10, borderWidth: 2, borderColor: "#A78BFA" }} />;
  }
  return <ActivityIndicator color="#A78BFA" accessibilityLabel={label} />;
}
