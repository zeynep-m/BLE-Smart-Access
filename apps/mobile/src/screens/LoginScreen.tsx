import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { LoginError } from "../auth/login";
import { useAuth } from "../auth/AuthProvider";

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function LoginScreen() {
  const { signIn, sessionMessage } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const submit = async () => {
    if (isSubmitting) return;
    const normalizedEmail = email.trim();

    if (
      !normalizedEmail ||
      normalizedEmail.length > 254 ||
      !emailPattern.test(normalizedEmail)
    ) {
      setError("Enter a valid email address.");
      return;
    }

    if (password.length < 8 || password.length > 128) {
      setError("Password must be between 8 and 128 characters.");
      return;
    }

    setError(null);
    setIsSubmitting(true);
    try {
      await signIn(normalizedEmail, password);
    } catch (loginError) {
      setError(
        loginError instanceof LoginError
          ? loginError.message
          : "An unexpected error occurred. Please try again.",
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <View style={styles.screen}>
      <View style={styles.content}>
        <View style={styles.logo}>
          <Text style={styles.logoText}>B</Text>
        </View>
        <Text style={styles.eyebrow}>BLE SMART ACCESS</Text>
        <Text style={styles.title}>Welcome back</Text>
        <Text style={styles.subtitle}>Sign in to access your assigned doors.</Text>

        <View style={styles.form}>
          <Text style={styles.label}>Email</Text>
          <TextInput
            autoCapitalize="none"
            autoComplete="email"
            autoCorrect={false}
            keyboardType="email-address"
            onChangeText={(value) => {
              setEmail(value);
              setError(null);
            }}
            editable={!isSubmitting}
            placeholder="you@example.com"
            placeholderTextColor="#6B7280"
            style={styles.input}
            textContentType="emailAddress"
            value={email}
          />

          <View style={styles.passwordLabel}>
            <Text style={styles.label}>Password</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={showPassword ? "Hide password" : "Show password"}
              onPress={() => setShowPassword((visible) => !visible)}
            >
              <Text style={styles.showPassword}>{showPassword ? "Hide" : "Show"}</Text>
            </Pressable>
          </View>
          <TextInput
            autoCapitalize="none"
            autoComplete="password"
            onChangeText={(value) => {
              setPassword(value);
              setError(null);
            }}
            editable={!isSubmitting}
            placeholder="Enter your password"
            placeholderTextColor="#6B7280"
            secureTextEntry={!showPassword}
            style={styles.input}
            textContentType="password"
            value={password}
          />

          {(error || sessionMessage) && (
            <Text style={styles.error}>{error || sessionMessage}</Text>
          )}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Log in"
            onPress={submit}
            accessibilityState={{ disabled: isSubmitting }}
            disabled={isSubmitting}
            style={[styles.loginButton, isSubmitting && styles.loginButtonDisabled]}
          >
            <Text style={styles.loginButtonText}>{isSubmitting ? "Signing in..." : "Log in"}</Text>
          </Pressable>
        </View>

        <Text style={styles.securityNote}>Your access is protected by secure authentication.</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    backgroundColor: "#0E0B16",
    flex: 1,
  },
  content: {
    flex: 1,
    justifyContent: "center",
    paddingHorizontal: 24,
  },
  logo: {
    alignItems: "center",
    alignSelf: "center",
    backgroundColor: "#7C3AED",
    borderRadius: 22,
    height: 72,
    justifyContent: "center",
    marginBottom: 20,
    width: 72,
  },
  logoText: {
    color: "#FFFFFF",
    fontSize: 36,
    fontWeight: "900",
  },
  eyebrow: {
    color: "#A78BFA",
    fontSize: 12,
    fontWeight: "800",
    letterSpacing: 1.4,
    textAlign: "center",
  },
  title: {
    color: "#E5E7EB",
    fontSize: 30,
    fontWeight: "800",
    marginTop: 8,
    textAlign: "center",
  },
  subtitle: {
    color: "#9CA3AF",
    fontSize: 15,
    lineHeight: 22,
    marginTop: 8,
    textAlign: "center",
  },
  form: {
    marginTop: 34,
  },
  label: {
    color: "#E5E7EB",
    fontSize: 13,
    fontWeight: "700",
    marginBottom: 8,
  },
  input: {
    backgroundColor: "#181423",
    borderColor: "#2A2438",
    borderRadius: 12,
    borderWidth: 1,
    color: "#E5E7EB",
    fontSize: 16,
    minHeight: 52,
    paddingHorizontal: 14,
    marginBottom: 18,
  },
  passwordLabel: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
  },
  showPassword: {
    color: "#A78BFA",
    fontSize: 13,
    fontWeight: "700",
    marginBottom: 8,
  },
  error: {
    color: "#FCA5A5",
    fontSize: 13,
    marginBottom: 16,
  },
  loginButton: {
    alignItems: "center",
    backgroundColor: "#7C3AED",
    borderRadius: 12,
    justifyContent: "center",
    minHeight: 52,
  },
  loginButtonDisabled: {
    opacity: 0.7,
  },
  loginButtonText: {
    color: "#FFFFFF",
    fontSize: 16,
    fontWeight: "800",
  },
  securityNote: {
    color: "#6B7280",
    fontSize: 12,
    lineHeight: 18,
    marginTop: 28,
    textAlign: "center",
  },
});
