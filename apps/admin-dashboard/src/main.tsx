import { StrictMode, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { dashboardTitle } from "./config";
import { login, logout, type DashboardSession } from "./auth";
import { UsersView } from "./UsersView";
import { PermissionsView } from "./PermissionsView";
import logo from "./assets/logo.png";

type UserStatus = "Active" | "Inactive";
type AdminRole = "Administrator" | "Viewer";

type User = {
  id: string;
  name: string;
  email: string;
  department: string;
  status: UserStatus;
};

const demoUsers: User[] = [
  { id: "U-1042", name: "Mina Aydın", email: "mina@example.com", department: "Facilities", status: "Active" },
  { id: "U-1043", name: "Can Korkmaz", email: "can@example.com", department: "Operations", status: "Active" },
  { id: "U-1044", name: "Elif Sarı", email: "elif@example.com", department: "Security", status: "Active" },
  { id: "U-1045", name: "Deniz Kaya", email: "deniz@example.com", department: "Facilities", status: "Inactive" },
  { id: "U-1046", name: "Ayşe Demir", email: "ayse@example.com", department: "Human Resources", status: "Active" },
];

type Door = {
  id: string;
  name: string;
  location: string;
};

const initialDoors: Door[] = [
  { id: "D-104", name: "Main entrance", location: "Building A, Floor 1" },
  { id: "D-210", name: "Server room", location: "Building A, Floor 2" },
  { id: "D-017", name: "Storage", location: "Building B, Basement" },
];

type AccessResult = "Granted" | "Denied";

type AccessRecord = {
  id: string;
  timestamp: string;
  userId: string;
  doorId: string;
  result: AccessResult;
};

const initialAccessRecords: AccessRecord[] = [
  { id: "E-000812", timestamp: "2026-11-20 22:41:07", userId: "U-1042", doorId: "D-104", result: "Granted" },
  { id: "E-000811", timestamp: "2026-11-20 22:38:52", userId: "U-1043", doorId: "D-210", result: "Denied" },
  { id: "E-000810", timestamp: "2026-11-20 22:30:15", userId: "U-1044", doorId: "D-017", result: "Granted" },
  { id: "E-000809", timestamp: "2026-11-20 22:12:44", userId: "U-1042", doorId: "D-104", result: "Denied" },
  { id: "E-000808", timestamp: "2026-11-20 21:58:03", userId: "U-1045", doorId: "D-104", result: "Granted" },
];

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
  const [activePage, setActivePage] = useState<"users" | "permissions" | "records">(() => {
    const hash = window.location.hash;
    if (hash === "#permissions") return "permissions";
    if (hash === "#records") return "records";
    return "users";
  });

  useEffect(() => {
    const updatePageFromHash = () => {
      if (window.location.hash === "#permissions") setActivePage("permissions");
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
          <a href="#dashboard">Dashboard</a>
          <a className={activePage === "users" ? "active" : ""} href="#users" aria-current={activePage === "users" ? "page" : undefined} onClick={() => setActivePage("users")}>Users</a>
          <a href="#doors">Doors</a>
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
          <div><span className="breadcrumb">Home / {activePage === "users" ? "Users" : activePage === "permissions" ? "Access Permissions" : "Access Records"}</span><h1>{activePage === "users" ? "Users" : activePage === "permissions" ? "Access Permissions" : "Access Records"}</h1></div>
          <select className="role-chip role-select" value={role} onChange={(event) => setRole(event.target.value as AdminRole)} aria-label="Preview role"><option>Administrator</option><option>Viewer</option></select>
        </header>
        <div className="demo-notice" role="note">Access records and role preview use demo data only. The role preview does not change your permissions.</div>

        {activePage === "users" ? (
          <UsersView token={session.accessToken} canEdit={role === "Administrator"} onUnauthorized={handleUnauthorized} />
        ) : activePage === "permissions" ? (
          <PermissionsView token={session.accessToken} canEdit={role === "Administrator"} onUnauthorized={handleUnauthorized} />
        ) : (
          <AccessRecordsView users={demoUsers} doors={initialDoors} records={initialAccessRecords} role={role} />
        )}
      </div>

    </div>
  );
}

function AccessRecordsView({ users, doors, records, role }: { users: User[]; doors: Door[]; records: AccessRecord[]; role: AdminRole }) {
  const [userFilter, setUserFilter] = useState("All");
  const [doorFilter, setDoorFilter] = useState("All");
  const [resultFilter, setResultFilter] = useState<"All" | AccessResult>("All");
  const [dateFilter, setDateFilter] = useState("2026-11-20");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const filtered = records
    .filter((record) => userFilter === "All" || record.userId === userFilter)
    .filter((record) => doorFilter === "All" || record.doorId === doorFilter)
    .filter((record) => resultFilter === "All" || record.result === resultFilter)
    .filter((record) => record.timestamp.startsWith(dateFilter))
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  const selected = filtered.find((record) => record.id === selectedId) ?? null;

  const resetFilters = () => {
    setUserFilter("All");
    setDoorFilter("All");
    setResultFilter("All");
    setDateFilter("2026-11-20");
  };

  return (
    <main className="content records-layout">
      <section className="page-heading">
        <div><p className="eyebrow">ACCESS MONITORING</p><h2>Access Records</h2></div>
        {role === "Administrator" && <button className="secondary-button" type="button">Export</button>}
      </section>

      <section className="records-toolbar" aria-label="Access record filters">
        <label>User<select value={userFilter} onChange={(event) => setUserFilter(event.target.value)}><option>All</option>{users.map((user) => <option key={user.id} value={user.id}>{user.name} ({user.id})</option>)}</select></label>
        <label>Door<select value={doorFilter} onChange={(event) => setDoorFilter(event.target.value)}><option>All</option>{doors.map((door) => <option key={door.id} value={door.id}>{door.name} ({door.id})</option>)}</select></label>
        <label>Date<input type="date" value={dateFilter} onChange={(event) => setDateFilter(event.target.value)} /></label>
        <label>Result<select value={resultFilter} onChange={(event) => setResultFilter(event.target.value as "All" | AccessResult)}><option>All</option><option>Granted</option><option>Denied</option></select></label>
        <button className="primary-button filter-apply" type="button">Apply</button>
        <button className="secondary-button" type="button" onClick={resetFilters}>Reset</button>
      </section>

      <div className="records-grid">
        <div className="table-wrap">
          <table>
            <thead><tr><th>Timestamp</th><th>User</th><th>Door</th><th>Result</th><th></th></tr></thead>
            <tbody>
              {filtered.map((record) => {
                const user = users.find((item) => item.id === record.userId);
                const door = doors.find((item) => item.id === record.doorId);
                return (
                  <tr key={record.id} className={selectedId === record.id ? "selected-row" : ""}>
                    <td className="mono">{record.timestamp}</td>
                    <td><strong>{user?.name}</strong><span className="department mono">{record.userId}</span></td>
                    <td><strong>{door?.name}</strong><span className="department mono">{record.doorId}</span></td>
                    <td><span className={`record-result ${record.result.toLowerCase()}`}><span aria-hidden="true">●</span>{record.result}</span></td>
                    <td><button className="detail-button" type="button" onClick={() => setSelectedId(record.id)}>Details</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {filtered.length === 0 && <div className="empty-state"><strong>No access records match your filters</strong><span>Try a wider date range or reset the filters.</span><button type="button" onClick={resetFilters}>Reset filters</button></div>}
        </div>

        {selected && (
          <aside className="record-detail" aria-label="Access record details">
            <div className="detail-header"><p>Record details</p><button type="button" aria-label="Close details" onClick={() => setSelectedId(null)}>×</button></div>
            <dl>
              <div><dt>Record ID</dt><dd className="mono">{selected.id}</dd></div>
              <div><dt>User</dt><dd>{users.find((user) => user.id === selected.userId)?.name} ({selected.userId})</dd></div>
              <div><dt>Door</dt><dd>{doors.find((door) => door.id === selected.doorId)?.name} ({selected.doorId})</dd></div>
              <div><dt>Time</dt><dd className="mono">{selected.timestamp}</dd></div>
              <div><dt>Result</dt><dd><span className={`record-result ${selected.result.toLowerCase()}`}><span aria-hidden="true">●</span>{selected.result}</span></dd></div>
            </dl>
            <p className="read-only-note">Read only. Records cannot be edited.</p>
          </aside>
        )}
      </div>
      <footer className="table-footer"><span>Showing {filtered.length} of {records.length} records</span><span>Newest first</span></footer>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
