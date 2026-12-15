import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  changedUserFields, createUser, deactivateUser, listUsers, updateUser, UserApiError,
  type User, type UserCreate, type UserUpdate,
} from "./users";

type Props = {
  token: string;
  canEdit: boolean;
  onUnauthorized: (token: string) => void;
};

export function UsersView({ token, canEdit, onUnauthorized }: Props) {
  const [users, setUsers] = useState<User[]>([]);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<"" | User["status"]>("");
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [form, setForm] = useState<{ mode: "add" | "edit"; user: User | null } | null>(null);
  const [deactivating, setDeactivating] = useState<User | null>(null);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionUncertain, setActionUncertain] = useState(false);
  const [message, setMessage] = useState("");
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const focusAfterRefresh = useRef(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  const cursor = cursors[cursors.length - 1];

  useLayoutEffect(() => {
    if (!form && !deactivating && returnFocus.current) {
      const target = focusAfterRefresh.current ? addButtonRef.current : returnFocus.current;
      if (target?.isConnected) target.focus();
      focusAfterRefresh.current = false;
      returnFocus.current = null;
    }
  }, [form, deactivating]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setUsers([]);
    setNextCursor(null);
    listUsers(token, { search, status, cursor }, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        setUsers(page.users);
        setNextCursor(page.nextCursor);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof UserApiError && failure.status === 401) onUnauthorized(token);
        else setError(failure instanceof Error ? failure.message : "Could not load users.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [token, search, status, cursor, revision, onUnauthorized]);

  const refresh = () => {
    setCursors([null]);
    setRevision((value) => value + 1);
  };

  const handleError = (failure: unknown) => {
    if (failure instanceof UserApiError && failure.status === 401) {
      setActionError("The change was not saved. Once your session is refreshed, please try again.");
      onUnauthorized(token);
    } else {
      setActionUncertain(!(failure instanceof UserApiError) || failure.outcomeUnknown);
      setActionError(failure instanceof Error ? failure.message : "Could not confirm the change. Refresh the list before retrying.");
    }
  };

  const save = async (input: UserCreate | UserUpdate) => {
    if (!form || saving || actionUncertain) return;
    setSaving(true);
    setActionError("");
    try {
      if (form.mode === "add" && "initialPassword" in input) {
        await createUser(token, input);
      } else if (form.mode === "edit" && form.user && !("initialPassword" in input) && Object.keys(input).length > 0) {
        await updateUser(token, form.user.id, input);
      } else {
        throw new Error("Cannot save this user. Close the form and try again.");
      }
      focusAfterRefresh.current = true;
      setForm(null);
      setMessage(form.mode === "add" ? "User added." : "User saved.");
      refresh();
    } catch (failure) {
      handleError(failure);
    } finally {
      setSaving(false);
    }
  };

  const deactivate = async () => {
    if (!deactivating || saving || actionUncertain) return;
    setSaving(true);
    setActionError("");
    try {
      await deactivateUser(token, deactivating.id);
      setMessage(`${deactivating.fullName} was deactivated.`);
      focusAfterRefresh.current = true;
      setDeactivating(null);
      refresh();
    } catch (failure) {
      handleError(failure);
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="content">
      <section className="page-heading">
        <div><p className="eyebrow">USER MANAGEMENT</p><h2>Users</h2></div>
        {canEdit && <button ref={addButtonRef} className="primary-button" type="button" onClick={(event) => { returnFocus.current = event.currentTarget; setActionError(""); setActionUncertain(false); setForm({ mode: "add", user: null }); }}>+ Add user</button>}
      </section>
      <form className="toolbar" aria-label="User filters" onSubmit={(event) => {
        event.preventDefault();
        setCursors([null]);
        setSearch(searchInput.trim());
      }}>
        <label className="search-field">
          <span className="sr-only">Search users by name or email</span>
          <input value={searchInput} maxLength={254} onChange={(event) => setSearchInput(event.target.value)} placeholder="Search name or email" />
        </label>
        <button className="secondary-button" type="submit">Search</button>
        <label className="filter-field">Status
          <select value={status} onChange={(event) => { setStatus(event.target.value as "" | User["status"]); setCursors([null]); }}>
            <option value="">All</option><option value="active">Active</option><option value="disabled">Inactive</option>
          </select>
        </label>
        <button className="secondary-button" type="button" onClick={refresh}>Refresh</button>
      </form>

      {error && <div className="login-error" role="alert">{error} <button type="button" onClick={refresh}>Retry</button></div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>Name</th><th>User ID</th><th>Email</th><th>Role</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>
            {users.map((user) => (
              <tr key={user.id}>
                <td><strong>{user.fullName}</strong></td>
                <td className="mono">{user.id}</td>
                <td>{user.email}</td>
                <td>{user.role === "admin" ? "Administrator" : "User"}</td>
                <td><span className={`status ${user.status === "active" ? "active" : "inactive"}`}><span aria-hidden="true">●</span>{user.status === "active" ? "Active" : "Inactive"}</span></td>
                <td>{canEdit ? <div className="row-actions">
                  <button type="button" onClick={(event) => { returnFocus.current = event.currentTarget; setActionError(""); setActionUncertain(false); setForm({ mode: "edit", user }); }}>Edit</button>
                  {user.status === "active" && <button className="danger-link" type="button" onClick={(event) => { returnFocus.current = event.currentTarget; setActionError(""); setActionUncertain(false); setDeactivating(user); }}>Deactivate</button>}
                </div> : <span className="no-action">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {loading && <div className="empty-state" role="status">Loading users…</div>}
        {!loading && !error && users.length === 0 && <div className="empty-state"><strong>No users found</strong><span>Try a different search or status.</span></div>}
      </div>
      <footer className="table-footer">
        <span>{loading ? "Loading…" : `Showing ${users.length} users on this page`}</span>
        <span className="pager">
          <button type="button" disabled={loading || cursors.length === 1} onClick={() => setCursors((value) => value.slice(0, -1))}>Previous</button>
          {" "}Page {cursors.length}{" "}
          <button type="button" disabled={loading || !nextCursor} onClick={() => nextCursor && setCursors((value) => [...value, nextCursor])}>Next</button>
        </span>
      </footer>
      {form && <UserForm key={form.user?.id ?? "new"} {...form} saving={saving} error={actionError} uncertain={actionUncertain} onCancel={() => { if (actionUncertain) { focusAfterRefresh.current = true; refresh(); } setForm(null); }} onSave={save} />}
      {deactivating && (
        <ModalDialog labelId="deactivate-title" alert onCancel={() => { if (!saving) { if (actionUncertain) { focusAfterRefresh.current = true; refresh(); } setDeactivating(null); } }}>
          <div className="modal confirm-modal">
            <div className="warning-icon">!</div><h2 id="deactivate-title">Deactivate user?</h2>
            <p>{deactivating.fullName} will be disabled and their active sessions will be revoked. Past access records are kept.</p>
            <p>Door revocation sync is not connected yet; deactivation alone may not immediately reach doors.</p>
            {actionError && <div className="login-error" role="alert">{actionError}</div>}
            <div className="modal-actions"><button className="secondary-button" type="button" disabled={saving} onClick={() => { if (actionUncertain) { focusAfterRefresh.current = true; refresh(); } setDeactivating(null); }}>{actionUncertain ? "Close and refresh" : "Cancel"}</button><button className="danger-button" type="button" disabled={saving || actionUncertain} onClick={deactivate}>{saving ? "Deactivating…" : "Deactivate"}</button></div>
          </div>
        </ModalDialog>
      )}
      {message && <button className="toast" type="button" onClick={() => setMessage("")} aria-live="polite">✓ {message}</button>}
    </main>
  );
}

export function ModalDialog({ children, labelId, alert = false, onCancel, onBackdrop }: {
  children: ReactNode;
  labelId: string;
  alert?: boolean;
  onCancel: () => void;
  onBackdrop?: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => { if (dialog.open) dialog.close(); };
  }, []);

  return (
    <dialog
      ref={ref}
      className="modal-backdrop"
      role={alert ? "alertdialog" : undefined}
      aria-modal="true"
      aria-labelledby={labelId}
      onCancel={(event) => { event.preventDefault(); onCancel(); }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        } else if (event.key === "Tab") {
          const dialog = event.currentTarget;
          const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          )).filter((element) => element.getClientRects().length > 0);
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (!first || !last) {
            event.preventDefault();
            dialog.focus();
          } else if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
            event.preventDefault();
            first.focus();
          }
        }
      }}
      onMouseDown={(event) => { if (event.target === event.currentTarget) onBackdrop?.(); }}
    >
      {children}
    </dialog>
  );
}

function UserForm({ mode, user, saving, error, uncertain, onCancel, onSave }: {
  mode: "add" | "edit";
  user: User | null;
  saving: boolean;
  error: string;
  uncertain: boolean;
  onCancel: () => void;
  onSave: (input: UserCreate | UserUpdate) => void;
}) {
  const [fullName, setFullName] = useState(user?.fullName ?? "");
  const [email, setEmail] = useState(user?.email ?? "");
  const [role, setRole] = useState<User["role"]>(user?.role ?? "user");
  const [status, setStatus] = useState<User["status"]>(user?.status ?? "active");
  const [password, setPassword] = useState("");
  const [validationError, setValidationError] = useState("");
  const [discardOpen, setDiscardOpen] = useState(false);
  const changes = user ? changedUserFields(user, { fullName, role, status }) : null;
  const dirty = fullName !== (user?.fullName ?? "") || email !== (user?.email ?? "") ||
    role !== (user?.role ?? "user") || status !== (user?.status ?? "active") || Boolean(password);
  const requestCancel = () => {
    if (saving) return;
    if (uncertain) {
      onCancel();
      return;
    }
    if (dirty) setDiscardOpen(true);
    else onCancel();
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || uncertain || discardOpen) return;
    if (!fullName.trim() || fullName.trim().length > 120) {
      setValidationError("Full name must be between 1 and 120 characters.");
    } else if (mode === "add" && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))) {
      setValidationError("Enter a valid email address.");
    } else if (mode === "add" && (password.length < 8 || password.length > 128)) {
      setValidationError("Initial password must be between 8 and 128 characters.");
    } else {
      setValidationError("");
      if (mode === "add") onSave({ fullName: fullName.trim(), email: email.trim(), role, initialPassword: password });
      else if (changes && Object.keys(changes).length > 0) onSave(changes);
    }
  };

  return (
    <>
      <ModalDialog labelId="user-form-title" onCancel={requestCancel} onBackdrop={requestCancel}>
        <form className="modal form-modal" onSubmit={submit} noValidate>
          <div className="modal-header"><div><span className="breadcrumb">Users / {mode === "add" ? "Add user" : "Edit user"}</span><h2 id="user-form-title">{mode === "add" ? "Add user" : "Edit user"}</h2></div><button className="icon-button" type="button" aria-label="Close" disabled={saving} onClick={requestCancel}>×</button></div>
          <p className="required-note">Fields marked * are required.</p>
          <div className="form-grid">
            {user && <label>User ID<input value={user.id} disabled /></label>}
            <label>Full name *<input value={fullName} maxLength={120} disabled={saving} onChange={(event) => setFullName(event.target.value)} /></label>
            <label>Email *<input type="email" value={email} maxLength={254} disabled={saving || mode === "edit"} onChange={(event) => setEmail(event.target.value)} /></label>
            <label>Role *<select value={role} disabled={saving} onChange={(event) => setRole(event.target.value as User["role"])}><option value="user">User</option><option value="admin">Administrator</option></select></label>
            {mode === "add" ? <label>Initial password *<input type="password" autoComplete="new-password" value={password} maxLength={128} disabled={saving} onChange={(event) => setPassword(event.target.value)} /></label> :
              <label>Status *<select value={status} disabled={saving} onChange={(event) => setStatus(event.target.value as User["status"])}><option value="active">Active</option><option value="disabled">Inactive</option></select></label>}
          </div>
          {mode === "edit" && <p className="required-note">Changing a user's role or status ends their active sessions. Door revocation sync is not connected yet. Email cannot be changed here.</p>}
          {(validationError || error) && <div className="login-error" role="alert">{validationError || error}</div>}
          <div className="modal-actions"><button className="secondary-button" type="button" disabled={saving} onClick={requestCancel}>{uncertain ? "Close and refresh" : "Cancel"}</button><button className="primary-button" type="submit" disabled={saving || uncertain || (mode === "edit" && !!changes && Object.keys(changes).length === 0)}>{saving ? "Saving…" : "Save user"}</button></div>
        </form>
      </ModalDialog>
      {discardOpen && <ModalDialog labelId="discard-title" alert onCancel={() => setDiscardOpen(false)}><div className="modal confirm-modal"><div className="warning-icon">!</div><h2 id="discard-title">Discard changes?</h2><p>Your unsaved user changes will be lost.</p><div className="modal-actions"><button className="secondary-button" type="button" onClick={() => setDiscardOpen(false)}>Cancel</button><button className="danger-button" type="button" onClick={onCancel}>Discard changes</button></div></div></ModalDialog>}
    </>
  );
}
