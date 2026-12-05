import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { dashboardTitle } from "./config";
import { login, logout, type DashboardSession } from "./auth";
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

const initialUsers: User[] = [
  { id: "U-1042", name: "Mina Aydın", email: "mina@example.com", department: "Facilities", status: "Active" },
  { id: "U-1043", name: "Can Korkmaz", email: "can@example.com", department: "Operations", status: "Active" },
  { id: "U-1044", name: "Elif Sarı", email: "elif@example.com", department: "Security", status: "Active" },
  { id: "U-1045", name: "Deniz Kaya", email: "deniz@example.com", department: "Facilities", status: "Inactive" },
  { id: "U-1046", name: "Ayşe Demir", email: "ayse@example.com", department: "Human Resources", status: "Active" },
];

type PermissionStatus = "Active" | "Expiring" | "Expired" | "Revoked";

type Door = {
  id: string;
  name: string;
  location: string;
};

type Permission = {
  id: string;
  userId: string;
  doorId: string;
  validFrom: string;
  validUntil: string;
  status: PermissionStatus;
};

const initialDoors: Door[] = [
  { id: "D-104", name: "Main entrance", location: "Building A, Floor 1" },
  { id: "D-210", name: "Server room", location: "Building A, Floor 2" },
  { id: "D-017", name: "Storage", location: "Building B, Basement" },
];

const initialPermissions: Permission[] = [
  { id: "P-001", userId: "U-1042", doorId: "D-104", validFrom: "2026-11-20 09:00", validUntil: "2026-11-27 17:00", status: "Active" },
  { id: "P-002", userId: "U-1043", doorId: "D-210", validFrom: "2026-11-18 08:00", validUntil: "2026-11-22 18:00", status: "Expiring" },
  { id: "P-003", userId: "U-1044", doorId: "D-017", validFrom: "2026-10-01 08:00", validUntil: "2026-10-31 18:00", status: "Expired" },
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

  const [users, setUsers] = useState(initialUsers);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"All" | UserStatus>("All");
  const [formMode, setFormMode] = useState<"add" | "edit" | null>(null);
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [deactivatingUser, setDeactivatingUser] = useState<User | null>(null);
  const [toast, setToast] = useState("");
  const [activePage, setActivePage] = useState<"users" | "permissions" | "records">(() => {
    const hash = window.location.hash;
    if (hash === "#permissions") return "permissions";
    if (hash === "#records") return "records";
    return "users";
  });
  const [permissions, setPermissions] = useState(initialPermissions);
  const [permissionFormOpen, setPermissionFormOpen] = useState(false);
  const [revokingPermission, setRevokingPermission] = useState<Permission | null>(null);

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

  const filteredUsers = users.filter((user) => {
    const matchesSearch = `${user.name} ${user.id} ${user.email}`.toLowerCase().includes(search.toLowerCase());
    const matchesStatus = statusFilter === "All" || user.status === statusFilter;
    return matchesSearch && matchesStatus;
  });

  const openAdd = () => {
    setEditingUser(null);
    setFormMode("add");
  };

  const openEdit = (user: User) => {
    setEditingUser(user);
    setFormMode("edit");
  };

  const saveUser = (value: User) => {
    if (formMode === "edit") {
      setUsers((current) => current.map((user) => user.id === value.id ? value : user));
      setToast("User saved.");
    } else {
      setUsers((current) => [value, ...current]);
      setToast("User added.");
    }
    setFormMode(null);
  };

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

  const deactivateUser = () => {
    if (!deactivatingUser) return;
    setUsers((current) => current.map((user) => user.id === deactivatingUser.id ? { ...user, status: "Inactive" } : user));
    setToast(`${deactivatingUser.name} was deactivated.`);
    setDeactivatingUser(null);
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
        <div className="demo-notice" role="note">Demo data only: users, permissions and access records are not connected to the backend. Changes are not saved.</div>

        {activePage === "users" ? (
          <main className="content">
            <section className="page-heading">
              <div><p className="eyebrow">USER MANAGEMENT</p><h2>Users</h2></div>
              {role === "Administrator" && <button className="primary-button" type="button" onClick={openAdd}>+ Add user</button>}
            </section>

            <section className="toolbar" aria-label="User filters">
              <label className="search-field">
                <span className="sr-only">Search users</span>
                <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search name, ID or email" />
              </label>
              <label className="filter-field">Status
                <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as "All" | UserStatus)}>
                  <option>All</option><option>Active</option><option>Inactive</option>
                </select>
              </label>
            </section>

            <div className="table-wrap">
              <table>
                <thead><tr><th>Name</th><th>User ID</th><th>Email</th><th>Status</th><th>Actions</th></tr></thead>
                <tbody>
                  {filteredUsers.map((user) => (
                    <tr key={user.id}>
                      <td><strong>{user.name}</strong><span className="department">{user.department}</span></td>
                      <td className="mono">{user.id}</td>
                      <td>{user.email}</td>
                      <td><span className={`status ${user.status.toLowerCase()}`}><span aria-hidden="true">●</span>{user.status}</span></td>
                      <td>{role === "Administrator" ? <div className="row-actions"><button type="button" onClick={() => openEdit(user)}>Edit</button>{user.status === "Active" && <button className="danger-link" type="button" onClick={() => setDeactivatingUser(user)}>Deactivate</button>}</div> : <span className="no-action">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {filteredUsers.length === 0 && <div className="empty-state"><strong>No users match your filters</strong><span>Try a wider search or reset the status filter.</span><button type="button" onClick={() => { setSearch(""); setStatusFilter("All"); }}>Reset filters</button></div>}
            </div>
            <footer className="table-footer"><span>Showing {filteredUsers.length} of {users.length} users</span><span>1 of 1</span></footer>
          </main>
        ) : activePage === "permissions" ? (
          <PermissionsView
            users={users}
            doors={initialDoors}
            permissions={permissions}
            onAssign={() => setPermissionFormOpen(true)}
            onRevoke={setRevokingPermission}
            role={role}
          />
        ) : (
          <AccessRecordsView users={users} doors={initialDoors} records={initialAccessRecords} role={role} />
        )}
      </div>

      {formMode && <UserForm mode={formMode} user={editingUser} users={users} onCancel={() => setFormMode(null)} onSave={saveUser} />}
      {deactivatingUser && <ConfirmDialog title="Deactivate user?" description={`${deactivatingUser.name} will no longer be able to receive new permissions. Past access records are kept.`} confirmLabel="Deactivate" onCancel={() => setDeactivatingUser(null)} onConfirm={deactivateUser} />}
      {permissionFormOpen && (
        <PermissionForm
          users={users}
          doors={initialDoors}
          permissions={permissions}
          onCancel={() => setPermissionFormOpen(false)}
          onSave={(permission) => {
            setPermissions((current) => [permission, ...current]);
            setPermissionFormOpen(false);
            setToast("Permission saved.");
          }}
        />
      )}
      {revokingPermission && <ConfirmDialog title="Revoke access?" description={`This permission for ${users.find((user) => user.id === revokingPermission.userId)?.name ?? "the user"} to open ${revokingPermission.doorId} will be revoked. Past access records are kept.`} confirmLabel="Revoke access" onCancel={() => setRevokingPermission(null)} onConfirm={() => { setPermissions((current) => current.map((permission) => permission.id === revokingPermission.id ? { ...permission, status: "Revoked" } : permission)); setRevokingPermission(null); setToast("Permission revoked."); }} />}
      {toast && <button className="toast" type="button" onClick={() => setToast("")} aria-live="polite">✓ {toast}</button>}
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

function PermissionsView({ users, doors, permissions, onAssign, onRevoke, role }: { users: User[]; doors: Door[]; permissions: Permission[]; onAssign: () => void; onRevoke: (permission: Permission) => void; role: AdminRole }) {
  const [userFilter, setUserFilter] = useState("All");
  const [doorFilter, setDoorFilter] = useState("All");
  const [statusFilter, setStatusFilter] = useState<"All" | PermissionStatus>("All");
  const filtered = permissions.filter((permission) => {
    return (userFilter === "All" || permission.userId === userFilter)
      && (doorFilter === "All" || permission.doorId === doorFilter)
      && (statusFilter === "All" || permission.status === statusFilter);
  });

  return (
    <main className="content">
      <section className="page-heading">
        <div><p className="eyebrow">PERMISSION MANAGEMENT</p><h2>Access Permissions</h2></div>
        {role === "Administrator" && <button className="primary-button" type="button" onClick={onAssign}>+ Assign access</button>}
      </section>
      <section className="permission-toolbar" aria-label="Permission filters">
        <label>User<select value={userFilter} onChange={(event) => setUserFilter(event.target.value)}><option>All</option>{users.filter((user) => user.status === "Active").map((user) => <option key={user.id} value={user.id}>{user.name} ({user.id})</option>)}</select></label>
        <label>Door<select value={doorFilter} onChange={(event) => setDoorFilter(event.target.value)}><option>All</option>{doors.map((door) => <option key={door.id} value={door.id}>{door.name} ({door.id})</option>)}</select></label>
        <label>Status<select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as "All" | PermissionStatus)}><option>All</option><option>Active</option><option>Expiring</option><option>Expired</option><option>Revoked</option></select></label>
      </section>
      <div className="table-wrap">
        <table>
          <thead><tr><th>User</th><th>Door</th><th>Valid from</th><th>Valid until</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>
            {filtered.map((permission) => {
              const user = users.find((item) => item.id === permission.userId);
              const door = doors.find((item) => item.id === permission.doorId);
              const canRevoke = permission.status === "Active" || permission.status === "Expiring";
              return (
                <tr key={permission.id} className={permission.status === "Expired" || permission.status === "Revoked" ? "muted-row" : ""}>
                  <td><strong>{user?.name}</strong><span className="department mono">{permission.userId}</span></td>
                  <td><strong>{door?.name}</strong><span className="department mono">{permission.doorId}</span></td>
                  <td className="mono">{permission.validFrom}</td>
                  <td className="mono">{permission.validUntil}</td>
                  <td><span className={`permission-status ${permission.status.toLowerCase()}`}><span aria-hidden="true">●</span>{permission.status}</span></td>
                  <td>{role === "Administrator" && canRevoke ? <button className="danger-link" type="button" onClick={() => onRevoke(permission)}>Revoke</button> : <span className="no-action">—</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {filtered.length === 0 && <div className="empty-state"><strong>No permissions match your filters</strong><span>Reset the filters or assign new access.</span></div>}
      </div>
      <footer className="table-footer"><span>Showing {filtered.length} of {permissions.length} permissions</span><span>1 of 1</span></footer>
    </main>
  );
}

function PermissionForm({ users, doors, permissions, onCancel, onSave }: { users: User[]; doors: Door[]; permissions: Permission[]; onCancel: () => void; onSave: (permission: Permission) => void }) {
  const [userId, setUserId] = useState("");
  const [doorId, setDoorId] = useState("");
  const [validFrom, setValidFrom] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [error, setError] = useState("");
  const [discardOpen, setDiscardOpen] = useState(false);
  const dirty = Boolean(userId || doorId || validFrom || validUntil);
  const requestCancel = () => dirty ? setDiscardOpen(true) : onCancel();
  const user = users.find((item) => item.id === userId);
  const door = doors.find((item) => item.id === doorId);

  const validateAndSave = () => {
    if (!userId || !doorId || !validFrom || !validUntil) {
      setError("Choose a user, door, start, and end time.");
      return;
    }
    if (new Date(validUntil) <= new Date(validFrom)) {
      setError("End time must be later than start time.");
      return;
    }
    const overlap = permissions.some((permission) => permission.userId === userId && permission.doorId === doorId && (permission.status === "Active" || permission.status === "Expiring") && new Date(validFrom) < new Date(permission.validUntil.replace(" ", "T")));
    if (overlap) {
      setError("This user already has an overlapping active permission for this door.");
      return;
    }
    const format = (value: string) => value.replace("T", " ").slice(0, 16);
    onSave({ id: `P-${String(Date.now()).slice(-6)}`, userId, doorId, validFrom: format(validFrom), validUntil: format(validUntil), status: "Active" });
  };

  return (
    <>
    <div className="modal-backdrop" role="presentation">
      <div className="modal form-modal" role="dialog" aria-modal="true" aria-labelledby="permission-title">
        <div className="modal-header"><div><span className="breadcrumb">Access Permissions / Assign access</span><h2 id="permission-title">Assign access</h2></div><button className="icon-button" type="button" aria-label="Close" onClick={requestCancel}>×</button></div>
        <form onSubmit={(event) => { event.preventDefault(); validateAndSave(); }}>
          <div className="form-grid">
            <label>User *<select value={userId} onChange={(event) => setUserId(event.target.value)}><option value="">Select active user</option>{users.filter((item) => item.status === "Active").map((item) => <option key={item.id} value={item.id}>{item.name} ({item.id})</option>)}</select></label>
            <label>Door *<select value={doorId} onChange={(event) => setDoorId(event.target.value)}><option value="">Select active door</option>{doors.map((item) => <option key={item.id} value={item.id}>{item.name} ({item.id})</option>)}</select></label>
            <label>Start date and time *<input type="datetime-local" value={validFrom} onChange={(event) => setValidFrom(event.target.value)} /></label>
            <label>End date and time *<input type="datetime-local" value={validUntil} onChange={(event) => setValidUntil(event.target.value)} /></label>
          </div>
          {user && door && validFrom && validUntil && <div className="permission-summary"><strong>Confirmation summary</strong><p>{user.name} can open {door.id} from {validFrom.replace("T", " ")} until {validUntil.replace("T", " ")}.</p></div>}
          {error && <div className="field-error permission-error" role="alert">{error}</div>}
          <div className="modal-actions"><button className="secondary-button" type="button" onClick={requestCancel}>Cancel</button><button className="primary-button" type="submit">Save permission</button></div>
        </form>
      </div>
    </div>
    {discardOpen && <ConfirmDialog title="Discard changes?" description="Your unsaved permission changes will be lost." confirmLabel="Discard changes" onCancel={() => setDiscardOpen(false)} onConfirm={() => { setDiscardOpen(false); onCancel(); }} />}
    </>
  );
}

function UserForm({ mode, user, users, onCancel, onSave }: { mode: "add" | "edit"; user: User | null; users: User[]; onCancel: () => void; onSave: (user: User) => void }) {
  const [id, setId] = useState(user?.id ?? "");
  const [name, setName] = useState(user?.name ?? "");
  const [email, setEmail] = useState(user?.email ?? "");
  const [department, setDepartment] = useState(user?.department ?? "");
  const [status, setStatus] = useState<UserStatus>(user?.status ?? "Active");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [discardOpen, setDiscardOpen] = useState(false);
  const initial = { id: user?.id ?? "", name: user?.name ?? "", email: user?.email ?? "", department: user?.department ?? "", status: user?.status ?? "Active" as UserStatus };
  const dirty = id !== initial.id || name !== initial.name || email !== initial.email || department !== initial.department || status !== initial.status;
  const requestCancel = () => dirty ? setDiscardOpen(true) : onCancel();

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const nextErrors: Record<string, string> = {};
    if (!/^U-[A-Z0-9-]+$/i.test(id.trim())) nextErrors.id = "Use the format U-1042.";
    if (mode === "add" && users.some((item) => item.id.toLowerCase() === id.trim().toLowerCase())) nextErrors.id = "This ID already exists. IDs must be unique.";
    if (!name.trim()) nextErrors.name = "Full name is required.";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) nextErrors.email = "Enter a valid email address.";
    if (!department.trim()) nextErrors.department = "Department is required.";
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length === 0) onSave({ id: id.trim().toUpperCase(), name: name.trim(), email: email.trim(), department: department.trim(), status });
  };

  return (
    <>
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && requestCancel()}>
      <form className="modal form-modal" onSubmit={submit} noValidate>
        <div className="modal-header"><div><span className="breadcrumb">Users / {mode === "add" ? "Add user" : "Edit user"}</span><h2>{mode === "add" ? "Add user" : "Edit user"}</h2></div><button className="icon-button" type="button" aria-label="Close" onClick={requestCancel}>×</button></div>
        <p className="required-note">Fields marked * are required.</p>
        <div className="form-grid">
          <label>User ID *<input value={id} disabled={mode === "edit"} onChange={(event) => setId(event.target.value)} aria-invalid={Boolean(errors.id)} /><span className="field-error">{errors.id}</span></label>
          <label>Full name *<input value={name} onChange={(event) => setName(event.target.value)} aria-invalid={Boolean(errors.name)} /><span className="field-error">{errors.name}</span></label>
          <label>Email *<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} aria-invalid={Boolean(errors.email)} /><span className="field-error">{errors.email}</span></label>
          <label>Department *<input value={department} onChange={(event) => setDepartment(event.target.value)} aria-invalid={Boolean(errors.department)} /><span className="field-error">{errors.department}</span></label>
          <label>Status *<select value={status} onChange={(event) => setStatus(event.target.value as UserStatus)}><option>Active</option><option>Inactive</option></select></label>
        </div>
        <div className="modal-actions"><button className="secondary-button" type="button" onClick={requestCancel}>Cancel</button><button className="primary-button" type="submit">Save user</button></div>
      </form>
    </div>
    {discardOpen && <ConfirmDialog title="Discard changes?" description="Your unsaved user changes will be lost." confirmLabel="Discard changes" onCancel={() => setDiscardOpen(false)} onConfirm={() => { setDiscardOpen(false); onCancel(); }} />}
    </>
  );
}

function ConfirmDialog({ title, description, confirmLabel, onCancel, onConfirm }: { title: string; description: string; confirmLabel: string; onCancel: () => void; onConfirm: () => void }) {
  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
        <div className="warning-icon">!</div><h2 id="confirm-title">{title}</h2><p>{description}</p>
        <div className="modal-actions"><button className="secondary-button" type="button" onClick={onCancel}>Cancel</button><button className="danger-button" type="button" onClick={onConfirm}>{confirmLabel}</button></div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
