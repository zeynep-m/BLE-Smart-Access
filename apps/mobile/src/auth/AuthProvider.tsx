import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { PropsWithChildren } from "react";
import {
  AuthApiError,
  LoginError,
  login,
  logout,
  refreshAuthSession,
  getApiBaseUrl,
} from "./login";
import type { AuthenticatedUser } from "./login";
import { createSessionManager } from "./session";
import { createAuthenticatedRequests } from "./authenticated-request";
import {
  clearAuthTokens,
  clearRefreshInProgress,
  getAuthTokens,
  isRefreshInProgress,
  markRefreshInProgress,
  saveAuthTokens,
} from "./token-storage";

type AuthContextValue = {
  user: AuthenticatedUser | null;
  isRestoring: boolean;
  restoreError: string | null;
  sessionMessage: string | null;
  retryRestore: () => void;
  signIn: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  authenticatedGet: (path: string, signal?: AbortSignal) => Promise<Response>;
  authenticatedPost: (path: string, body: unknown, signal?: AbortSignal) => Promise<Response>;
  getSessionSignal: () => AbortSignal;
};

const AuthContext = createContext<AuthContextValue | null>(null);

const sessionManager = createSessionManager<AuthenticatedUser>({
  getTokens: getAuthTokens,
  saveTokens: saveAuthTokens,
  clearTokens: clearAuthTokens,
  isRefreshInProgress,
  markRefreshInProgress,
  clearRefreshInProgress,
  refresh: refreshAuthSession,
  isInvalidRefresh: (error) => error instanceof AuthApiError && error.status === 401,
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unable to restore your session. Please try again.";
}

export function AuthProvider({ children }: PropsWithChildren) {
  const [user, setUser] = useState<AuthenticatedUser | null>(null);
  const [isRestoring, setIsRestoring] = useState(true);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [sessionMessage, setSessionMessage] = useState<string | null>(null);
  const sessionAbort = useRef(new AbortController());
  const requests = useRef(createAuthenticatedRequests({
    getTokens: getAuthTokens,
    refresh: sessionManager.refresh,
    signedOut: (message) => {
      sessionAbort.current.abort();
      setSessionMessage(message);
      setUser(null);
    },
  })).current;

  const restoreSession = useCallback(async () => {
    setIsRestoring(true);
    setRestoreError(null);

    try {
      const result = await sessionManager.restore();
      if (result.kind === "signed-out") {
        setUser(null);
        setSessionMessage(result.message);
        return;
      }
      sessionAbort.current = new AbortController();
      setSessionMessage(null);
      setUser(result.session.user);
    } catch (error) {
      setRestoreError(errorMessage(error));
    } finally {
      setIsRestoring(false);
    }
  }, []);

  useEffect(() => {
    void restoreSession();
  }, [restoreSession]);

  const signIn = useCallback(async (email: string, password: string) => {
    sessionAbort.current.abort();
    requests.invalidate();
    await requests.exclusive(async () => {
      const authenticatedUser = await login(email, password);
      sessionAbort.current = new AbortController();
      setRestoreError(null);
      setSessionMessage(null);
      setUser(authenticatedUser);
    });
  }, [requests]);

  const signOut = useCallback(async () => {
    sessionAbort.current.abort();
    requests.invalidate();
    try {
      await requests.exclusive(async () => {
        const tokens = await getAuthTokens();
        if (!tokens) {
          setSessionMessage(
            "Local session cleared, but server logout could not be confirmed. Please sign in again.",
          );
          setUser(null);
          return;
        }

        try {
          await logout(tokens.accessToken);
        } catch (error) {
          if (!(error instanceof AuthApiError && error.status === 401)) {
            throw error;
          }

          const result = await sessionManager.refresh(tokens.refreshToken);
          if (result.kind === "signed-out") {
            setSessionMessage(
              "Local session cleared, but server logout could not be confirmed. Please sign in again.",
            );
            setUser(null);
            return;
          }

          await logout(result.session.accessToken);
        }

        await clearAuthTokens();
        setUser(null);
      });
    } catch (error) {
      sessionAbort.current = new AbortController();
      throw error;
    }
  }, [requests]);

  const authenticatedGet = useCallback((path: string, signal?: AbortSignal) => {
    const url = `${getApiBaseUrl()}${path}`;
    return requests.request(
      (accessToken) => fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal,
      }),
      signal,
    );
  }, [requests]);

  const authenticatedPost = useCallback((path: string, body: unknown, signal?: AbortSignal) => {
    const url = `${getApiBaseUrl()}${path}`;
    return requests.request(
      (accessToken) => fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      }),
      signal,
    );
  }, [requests]);

  const getSessionSignal = useCallback(() => sessionAbort.current.signal, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        isRestoring,
        restoreError,
        sessionMessage,
        retryRestore: () => void restoreSession(),
        signIn,
        signOut,
        authenticatedGet,
        authenticatedPost,
        getSessionSignal,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new LoginError("Authentication must be used inside AuthProvider.");
  }
  return context;
}
