import { useCallback, useEffect, useRef, useState } from "react";
import "./styles.css";
import { dashboardTitle } from "./config";
import { hasPendingLogout, isCurrentSession, listenForSessionChanges, login, logout, refresh, restore, type DashboardSession } from "./auth";
import { UsersView } from "./UsersView";
import { DoorsView } from "./DoorsView";
import { keepHeldPage } from "./navigationGuard";
import { AccessRecordsView } from "./AccessRecordsView";
import { PermissionsView } from "./PermissionsView";
import { DashboardView } from "./DashboardView";
import { AssistantView } from "./AssistantView";
import logo from "./assets/logo.png";

type AdminRole = "Administrator" | "Viewer";

function LoginScreen({ onLogin, sessionNotice }: { onLogin: (session: DashboardSession) => void; sessionNotice: string }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError("");
    if (!email.trim() || !password) {
      setError("Enter your email and password.");
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError("Enter a valid email address.");
      return;
    }
    setLoading(true);
    try {
      onLogin(await login(email.trim(), password));
    } catch (error) {
      setError(error instanceof Error ? error.message : "Sign-in failed. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="login-screen">
      <form className="login-card" onSubmit={submit} noValidate>
        <div className="login-brand"><img className="brand-mark" src={logo} alt="" /><span>{dashboardTitle}</span></div>
        {sessionNotice && <div className="login-error" role="alert">{sessionNotice}</div>}
        <h1>Administrator sign in</h1>
        <p className="login-subtitle">Enter your account details to continue.</p>
        <label>Email<input type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="name@example.com" aria-invalid={Boolean(error)} /></label>
        <label>Password<div className="password-field"><input type={showPassword ? "text" : "password"} autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="••••••••" /><button type="button" onClick={() => setShowPassword((value) => !value)}>{showPassword ? "Hide" : "Show"}</button></div></label>
        {error && <div className="login-error" role="alert">{error}</div>}
        <button className="primary-button login-button" type="submit" disabled={loading}>{loading ? "Signing in…" : "Log in"}</button>
      </form>
    </main>
  );
}

export function App() {
  const [session, setSession] = useState<DashboardSession | null>(null);
  const [restoring, setRestoring] = useState(true);
  const [sessionNotice, setSessionNotice] = useState("");
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<{ session: DashboardSession; message: string } | null>(null);
  const [otherLogoutPending, setOtherLogoutPending] = useState(false);
  const [role, setRole] = useState<AdminRole>("Administrator");
  const activeSession = useRef(session);
  activeSession.current = session;
  const refreshing = useRef<Promise<void> | null>(null);
  const logoutPending = useRef(false);
  const logoutUnconfirmed = useRef(false);
  logoutUnconfirmed.current = (logoutError !== null && logoutError.session === session) || otherLogoutPending;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    let cancelled = false;
    restore().then((restored) => {
      if (cancelled) return;
      if (restored && isCurrentSession(restored)) {
        activeSession.current = restored;
        setSession(restored);
      }
    }).catch(() => {
      if (!cancelled) setSessionNotice("Your session could not be restored. Sign in again.");
    }).finally(() => {
      if (!cancelled) setRestoring(false);
    });
    return () => { cancelled = true; };
  }, []);
  const startRefresh = useCallback((current: DashboardSession) => {
    if (refreshing.current || logoutPending.current || logoutUnconfirmed.current || activeSession.current !== current) return;
    if (hasPendingLogout(current)) {
      setOtherLogoutPending(true);
      return;
    }
    const request = refresh(current).then((next) => {
      if (!mounted.current || activeSession.current !== current) return;
      if (!isCurrentSession(next)) {
        activeSession.current = null;
        setSession(null);
        setSessionNotice("Your session is no longer available. Sign in again.");
        return;
      }
      activeSession.current = next;
      setSession(next);
    }).catch(() => {
      if (!mounted.current || activeSession.current !== current) return;
      const pendingLogout = hasPendingLogout(current);
      if (pendingLogout && Date.now() < current.expiresAt) {
        setOtherLogoutPending(true);
        return;
      }
      activeSession.current = null;
      setSession(null);
      setSessionNotice(logoutPending.current || pendingLogout
        ? "Your session could not be refreshed and logout was not confirmed. Sign in again."
        : "Your session could not be refreshed. Sign in again.");
    }).finally(() => {
      if (refreshing.current === request) refreshing.current = null;
    });
    refreshing.current = request;
  }, []);
  const handleUnauthorized = useCallback((token: string) => {
    const current = activeSession.current;
    if (!current || current.accessToken !== token || refreshing.current || logoutPending.current) return;
    if (logoutUnconfirmed.current || hasPendingLogout(current)) {
      if (Date.now() >= current.expiresAt) {
        activeSession.current = null;
        setSession(null);
        setSessionNotice("Your session expired and log out was not confirmed. Sign in again.");
      } else {
        setOtherLogoutPending(hasPendingLogout(current));
      }
      return;
    }
    if (current.generation && Date.now() >= current.expiresAt - 60_000) {
      startRefresh(current);
      return;
    }
    activeSession.current = null;
    setSession(null);
    setSessionNotice("Your session expired. Sign in again.");
  }, [startRefresh]);
  const [activePage, setActivePage] = useState<"dashboard" | "users" | "doors" | "permissions" | "records">(() => {
    const hash = window.location.hash;
    if (hash === "#dashboard") return "dashboard";
    if (hash === "#doors") return "doors";
    if (hash === "#permissions") return "permissions";
    if (hash === "#records") return "records";
    return "users";
  });

  useEffect(() => {
    const updatePageFromHash = () => {
      if (keepHeldPage()) return;
      if (window.location.hash === "#dashboard") setActivePage("dashboard");
      else if (window.location.hash === "#doors") setActivePage("doors");
      else if (window.location.hash === "#permissions") setActivePage("permissions");
      else if (window.location.hash === "#records") setActivePage("records");
      else setActivePage("users");
    };
    window.addEventListener("hashchange", updatePageFromHash);
    return () => window.removeEventListener("hashchange", updatePageFromHash);
  }, []);

  useEffect(() => {
    if (!session || loggingOut) return;
    const now = Date.now();
    const unconfirmed = (logoutError !== null && logoutError.session === session) || otherLogoutPending;
    const refreshAt = session.generation && !unconfirmed
      ? Math.max(now + (session.expiresAt - now) / 2, session.expiresAt - 60_000)
      : session.expiresAt;
    const expireOrRefresh = () => {
      if (activeSession.current !== session || logoutPending.current) return;
      if (unconfirmed || hasPendingLogout(session)) {
        if (Date.now() >= session.expiresAt) {
          activeSession.current = null;
          setSession(null);
          setSessionNotice("Your session expired and log out was not confirmed. Sign in again.");
        } else if (!unconfirmed) {
          setOtherLogoutPending(true);
        }
      } else if (session.generation && Date.now() >= refreshAt) {
        startRefresh(session);
      } else if (Date.now() >= session.expiresAt) {
        activeSession.current = null;
        setSession(null);
        setSessionNotice("Your session expired. Sign in again.");
      }
    };
    const timer = window.setTimeout(expireOrRefresh, Math.max(0, refreshAt - Date.now()));
    document.addEventListener("visibilitychange", expireOrRefresh);
    const checkSession = () => {
      if (activeSession.current !== session) return;
      if (isCurrentSession(session)) {
        setOtherLogoutPending(hasPendingLogout(session));
      } else {
        activeSession.current = null;
        setSession(null);
        setSessionNotice("Your session is no longer available. Sign in again.");
      }
    };
    const stopListening = listenForSessionChanges(checkSession);
    checkSession();
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", expireOrRefresh);
      stopListening();
    };
  }, [session, loggingOut, logoutError, otherLogoutPending, startRefresh]);

  if (restoring) return <main className="login-screen"><p role="status">Checking session…</p></main>;
  if (!session) {
    return <LoginScreen onLogin={(nextSession) => { activeSession.current = nextSession; setSessionNotice(""); setLogoutError(null); setOtherLogoutPending(false); setSession(nextSession); }} sessionNotice={sessionNotice} />;
  }

  const handleLogout = async () => {
    if (logoutPending.current) return;
    logoutPending.current = true;
    setLogoutError(null);
    setLoggingOut(true);
    try {
      await refreshing.current;
      const current = activeSession.current;
      if (!current) return;
      await logout(current.accessToken, current.generation);
      if (activeSession.current === current) {
        activeSession.current = null;
        setSession(null);
      }
    } catch (error) {
      const current = activeSession.current;
      if (current) setLogoutError({ session: current, message: error instanceof Error ? error.message : "Log out could not be confirmed. Please retry." });
    } finally {
      logoutPending.current = false;
      setLoggingOut(false);
    }
  };

  return (
    <div className="app-shell">
      <aside className="sidebar" aria-label="Primary navigation">
        <div className="brand"><img className="brand-mark" src={logo} alt="" /><span>{dashboardTitle}</span></div>
        <nav className="nav">
          <a className={activePage === "dashboard" ? "active" : ""} href="#dashboard" aria-current={activePage === "dashboard" ? "page" : undefined} onClick={() => setActivePage("dashboard")}>Dashboard</a>
          <a className={activePage === "users" ? "active" : ""} href="#users" aria-current={activePage === "users" ? "page" : undefined} onClick={() => setActivePage("users")}>Users</a>
          <a className={activePage === "doors" ? "active" : ""} href="#doors" aria-current={activePage === "doors" ? "page" : undefined} onClick={() => setActivePage("doors")}>Doors</a>
          <a className={activePage === "permissions" ? "active" : ""} href="#permissions" aria-current={activePage === "permissions" ? "page" : undefined} onClick={() => setActivePage("permissions")}>Access Permissions</a>
          <a className={activePage === "records" ? "active" : ""} href="#records" aria-current={activePage === "records" ? "page" : undefined} onClick={() => setActivePage("records")}>Access Records</a>
        </nav>
        <div className="sidebar-footer">
          <a className="help-link" href="#help">Help</a>
          <div className="signed-in">
            <div className="avatar">{(session.user.fullName || session.user.email).slice(0, 1).toUpperCase()}</div>
            <div><strong>{session.user.fullName || session.user.email}</strong><span>{session.user.email}</span></div>
          </div>
          {logoutError?.session === session && <div className="login-error" role="alert">{logoutError.message}</div>}
          {otherLogoutPending && logoutError?.session !== session && <div className="login-error" role="alert">Log out has not been confirmed. Please retry.</div>}
          <button className="logout" type="button" onClick={handleLogout} disabled={loggingOut}>{loggingOut ? "Logging out…" : "Log out"}</button>
        </div>
      </aside>

      <div className="workspace">
        <header className="topbar">
          <div><span className="breadcrumb">Home / {activePage === "dashboard" ? "Dashboard" : activePage === "users" ? "Users" : activePage === "doors" ? "Doors" : activePage === "permissions" ? "Access Permissions" : "Access Records"}</span><h1>{activePage === "dashboard" ? "Dashboard" : activePage === "users" ? "Users" : activePage === "doors" ? "Doors" : activePage === "permissions" ? "Access Permissions" : "Access Records"}</h1></div>
          <select className="role-chip role-select" value={role} onChange={(event) => setRole(event.target.value as AdminRole)} aria-label="Preview role"><option>Administrator</option><option>Viewer</option></select>
        </header>
        <div className="demo-notice" role="note">The role preview only changes dashboard controls. The backend enforces administrator access.</div>

        {activePage === "dashboard" ? (
          <DashboardView token={session.accessToken} onUnauthorized={handleUnauthorized} />
        ) : activePage === "doors" ? (
          <DoorsView token={session.accessToken} canEdit={role === "Administrator"} onUnauthorized={handleUnauthorized} />
        ) : activePage === "permissions" ? (
          <PermissionsView token={session.accessToken} canEdit={role === "Administrator"} onUnauthorized={handleUnauthorized} />
        ) : activePage === "records" ? (
          <AccessRecordsView token={session.accessToken} canReview={role === "Administrator"} onUnauthorized={handleUnauthorized} />
        ) : (
          <UsersView token={session.accessToken} canEdit={role === "Administrator"} onUnauthorized={handleUnauthorized} />
        )}
      </div>

      <AssistantView token={session.accessToken} onUnauthorized={handleUnauthorized} canUse={role === "Administrator"} />
    </div>
  );
}
