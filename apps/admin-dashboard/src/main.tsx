import { StrictMode, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { dashboardTitle } from "./config";
import { login, logout, type DashboardSession } from "./auth";
import { UsersView } from "./UsersView";
import { DoorsView } from "./DoorsView";
import { AccessRecordsView } from "./AccessRecordsView";
import { PermissionsView } from "./PermissionsView";
import { DashboardView } from "./DashboardView";
import { AssistantView } from "./AssistantView";
import logo from "./assets/logo.png";

type AdminRole = "Administrator" | "Viewer";

function LoginScreen({ onLogin, sessionExpired }: { onLogin: (session: DashboardSession) => void; sessionExpired: boolean }) {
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
        {sessionExpired && <div className="login-error" role="alert">Your session expired. Sign in again.</div>}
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

function App() {
  const [session, setSession] = useState<DashboardSession | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [loggingOut, setLoggingOut] = useState<DashboardSession | null>(null);
  const [logoutError, setLogoutError] = useState<{ session: DashboardSession; message: string } | null>(null);
  const [role, setRole] = useState<AdminRole>("Administrator");
  const activeSession = useRef(session);
  activeSession.current = session;
  const handleUnauthorized = useCallback((token: string) => {
    if (activeSession.current?.accessToken !== token) return;
    setSession(null);
    setSessionExpired(true);
  }, []);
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
    if (!session) return;
    const expire = () => {
      if (Date.now() >= session.expiresAt) {
        setSession(null);
        setSessionExpired(true);
      }
    };
    const timer = window.setTimeout(expire, Math.max(0, session.expiresAt - Date.now()));
    document.addEventListener("visibilitychange", expire);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", expire);
    };
  }, [session]);

  if (!session) {
    return <LoginScreen onLogin={(nextSession) => { setSessionExpired(false); setLogoutError(null); setSession(nextSession); }} sessionExpired={sessionExpired} />;
  }

  const handleLogout = async () => {
    setLogoutError(null);
    setLoggingOut(session);
    try {
      await logout(session.accessToken);
      setSession((current) => current === session ? null : current);
    } catch (error) {
      setLogoutError({ session, message: error instanceof Error ? error.message : "Log out could not be confirmed. Please retry." });
    } finally {
      setLoggingOut((current) => current === session ? null : current);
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
          <button className="logout" type="button" onClick={handleLogout} disabled={loggingOut === session}>{loggingOut === session ? "Logging out…" : "Log out"}</button>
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
          <AccessRecordsView token={session.accessToken} onUnauthorized={handleUnauthorized} />
        ) : (
          <UsersView token={session.accessToken} canEdit={role === "Administrator"} onUnauthorized={handleUnauthorized} />
        )}
      </div>

      <AssistantView token={session.accessToken} onUnauthorized={handleUnauthorized} canUse={role === "Administrator"} />
    </div>
  );
}


createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
