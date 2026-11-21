import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { dashboardTitle } from "./config";

type UserStatus = "Active" | "Inactive";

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

function App() {
  const [users, setUsers] = useState(initialUsers);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"All" | UserStatus>("All");
  const [formMode, setFormMode] = useState<"add" | "edit" | null>(null);
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [deactivatingUser, setDeactivatingUser] = useState<User | null>(null);
  const [toast, setToast] = useState("");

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

  const deactivateUser = () => {
    if (!deactivatingUser) return;
    setUsers((current) => current.map((user) => user.id === deactivatingUser.id ? { ...user, status: "Inactive" } : user));
    setToast(`${deactivatingUser.name} was deactivated.`);
    setDeactivatingUser(null);
  };

  return (
    <div className="app-shell">
      <aside className="sidebar" aria-label="Primary navigation">
        <div className="brand"><span className="brand-mark">B</span><span>{dashboardTitle}</span></div>
        <nav className="nav">
          <a href="#dashboard">Dashboard</a>
          <a className="active" href="#users" aria-current="page">Users</a>
          <a href="#doors">Doors</a>
          <a href="#permissions">Access Permissions</a>
          <a href="#records">Access Records</a>
        </nav>
        <div className="sidebar-footer">
          <a className="help-link" href="#help">Help</a>
          <div className="signed-in">
            <div className="avatar">ZM</div>
            <div><strong>Zeynep M.</strong><span>Administrator</span></div>
          </div>
          <button className="logout" type="button">Log out</button>
        </div>
      </aside>

      <div className="workspace">
        <header className="topbar">
          <div><span className="breadcrumb">Home / Users</span><h1>Users</h1></div>
          <span className="role-chip">Administrator</span>
        </header>

        <main className="content">
          <section className="page-heading">
            <div><p className="eyebrow">USER MANAGEMENT</p><h2>Users</h2></div>
            <button className="primary-button" type="button" onClick={openAdd}>+ Add user</button>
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
                    <td><div className="row-actions"><button type="button" onClick={() => openEdit(user)}>Edit</button>{user.status === "Active" && <button className="danger-link" type="button" onClick={() => setDeactivatingUser(user)}>Deactivate</button>}</div></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {filteredUsers.length === 0 && <div className="empty-state"><strong>No users match your filters</strong><span>Try a wider search or reset the status filter.</span><button type="button" onClick={() => { setSearch(""); setStatusFilter("All"); }}>Reset filters</button></div>}
          </div>
          <footer className="table-footer"><span>Showing {filteredUsers.length} of {users.length} users</span><span>1 of 1</span></footer>
        </main>
      </div>

      {formMode && <UserForm mode={formMode} user={editingUser} users={users} onCancel={() => setFormMode(null)} onSave={saveUser} />}
      {deactivatingUser && <ConfirmDialog title="Deactivate user?" description={`${deactivatingUser.name} will no longer be able to receive new permissions. Past access records are kept.`} confirmLabel="Deactivate" onCancel={() => setDeactivatingUser(null)} onConfirm={deactivateUser} />}
      {toast && <button className="toast" type="button" onClick={() => setToast("")} aria-live="polite">✓ {toast}</button>}
    </div>
  );
}

function UserForm({ mode, user, users, onCancel, onSave }: { mode: "add" | "edit"; user: User | null; users: User[]; onCancel: () => void; onSave: (user: User) => void }) {
  const [id, setId] = useState(user?.id ?? "");
  const [name, setName] = useState(user?.name ?? "");
  const [email, setEmail] = useState(user?.email ?? "");
  const [department, setDepartment] = useState(user?.department ?? "");
  const [status, setStatus] = useState<UserStatus>(user?.status ?? "Active");
  const [errors, setErrors] = useState<Record<string, string>>({});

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
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onCancel()}>
      <form className="modal form-modal" onSubmit={submit} noValidate>
        <div className="modal-header"><div><span className="breadcrumb">Users / {mode === "add" ? "Add user" : "Edit user"}</span><h2>{mode === "add" ? "Add user" : "Edit user"}</h2></div><button className="icon-button" type="button" aria-label="Close" onClick={onCancel}>×</button></div>
        <p className="required-note">Fields marked * are required.</p>
        <div className="form-grid">
          <label>User ID *<input value={id} disabled={mode === "edit"} onChange={(event) => setId(event.target.value)} aria-invalid={Boolean(errors.id)} /><span className="field-error">{errors.id}</span></label>
          <label>Full name *<input value={name} onChange={(event) => setName(event.target.value)} aria-invalid={Boolean(errors.name)} /><span className="field-error">{errors.name}</span></label>
          <label>Email *<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} aria-invalid={Boolean(errors.email)} /><span className="field-error">{errors.email}</span></label>
          <label>Department *<input value={department} onChange={(event) => setDepartment(event.target.value)} aria-invalid={Boolean(errors.department)} /><span className="field-error">{errors.department}</span></label>
          <label>Status *<select value={status} onChange={(event) => setStatus(event.target.value as UserStatus)}><option>Active</option><option>Inactive</option></select></label>
        </div>
        <div className="modal-actions"><button className="secondary-button" type="button" onClick={onCancel}>Cancel</button><button className="primary-button" type="submit">Save user</button></div>
      </form>
    </div>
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
