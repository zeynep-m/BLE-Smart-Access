import * as SecureStore from "expo-secure-store";

const ACCESS_TOKEN_KEY = "ble-smart-access.access-token";
const REFRESH_TOKEN_KEY = "ble-smart-access.refresh-token";
const REFRESH_IN_PROGRESS_KEY = "ble-smart-access.refresh-in-progress";

export type AuthTokens = {
  accessToken: string;
  refreshToken: string;
};

function assertToken(value: string, name: keyof AuthTokens): void {
  if (!value.trim()) {
    throw new Error(`${name} must not be empty`);
  }
}

export async function saveAuthTokens(tokens: AuthTokens): Promise<void> {
  assertToken(tokens.accessToken, "accessToken");
  assertToken(tokens.refreshToken, "refreshToken");

  try {
    await SecureStore.setItemAsync(ACCESS_TOKEN_KEY, tokens.accessToken);
    await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, tokens.refreshToken);
  } catch (error) {
    await Promise.all([
      SecureStore.deleteItemAsync(ACCESS_TOKEN_KEY),
      SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY),
    ]);
    throw error;
  }
}

export async function getAuthTokens(): Promise<AuthTokens | null> {
  const [accessToken, refreshToken] = await Promise.all([
    SecureStore.getItemAsync(ACCESS_TOKEN_KEY),
    SecureStore.getItemAsync(REFRESH_TOKEN_KEY),
  ]);

  if (!accessToken && !refreshToken) {
    return null;
  }

  if (!accessToken || !refreshToken) {
    await clearAuthTokens();
    throw new Error("Stored authentication tokens are incomplete");
  }

  return { accessToken, refreshToken };
}

export async function clearAuthTokens(): Promise<void> {
  await Promise.all([
    SecureStore.deleteItemAsync(ACCESS_TOKEN_KEY),
    SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY),
  ]);
  await SecureStore.deleteItemAsync(REFRESH_IN_PROGRESS_KEY);
}

export async function isRefreshInProgress(): Promise<boolean> {
  return (await SecureStore.getItemAsync(REFRESH_IN_PROGRESS_KEY)) !== null;
}

export async function markRefreshInProgress(): Promise<void> {
  await SecureStore.setItemAsync(REFRESH_IN_PROGRESS_KEY, "1");
}

export async function clearRefreshInProgress(): Promise<void> {
  await SecureStore.deleteItemAsync(REFRESH_IN_PROGRESS_KEY);
}
