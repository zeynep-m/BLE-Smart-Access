import { useEffect, useRef, useState } from "react";
import { ModalDialog } from "./UsersView";
import { listUsers, UserApiError, type User } from "./users";
import {
  createPermission, listDoors, listPermissions, localDateTime, PermissionApiError, revokePermission, uuidPattern,
  type Door, type Permission, type PermissionCreate,
} from "./permissions";

type Props = { token: string; canEdit: boolean; onUnauthorized: (token: string) => void };

export function PermissionsView({ token, canEdit, onUnauthorized }: Props) {
  const [filterInput, setFilterInput] = useState({ userId: "", doorId: "" });
  const [filter, setFilter] = useState(filterInput);
  const [filterError, setFilterError] = useState("");
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [formOpen, setFormOpen] = useState(false);
  const [revoking, setRevoking] = useState<Permission | null>(null);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [reviewFilter, setReviewFilter] = useState<{ userId: string; doorId: string } | null>(null);
  const [message, setMessage] = useState("");
  const returnFocus = useRef<HTMLElement | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const cursor = cursors[cursors.length - 1];

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setPermissions([]);
    setNextCursor(null);
    listPermissions(token, { ...filter, cursor }, controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) {
          setPermissions(page.permissions);
          setNextCursor(page.nextCursor);
        }
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof PermissionApiError && failure.status === 401) onUnauthorized(token);
        else setError(failure instanceof Error ? failure.message : "Could not load permissions.");
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [token, filter, cursor, revision, onUnauthorized]);

  useEffect(() => {
    if (!canEdit) {
      setFormOpen(false);
      setRevoking(null);
    }
  }, [canEdit]);

  const refresh = () => {
    setCursors([null]);
    setRevision((value) => value + 1);
  };
  const close = (afterWrite = false) => {
    if (saving) return;
    setFormOpen(false);
    setRevoking(null);
    if (uncertain || afterWrite) {
      if (reviewFilter) { setFilterInput(reviewFilter); setFilter(reviewFilter); }
      refresh();
    }
    const target = afterWrite || uncertain ? addButton.current : returnFocus.current;
    window.setTimeout(() => { if (target?.isConnected) target.focus(); }, 0);
  };
  const handleError = (failure: unknown) => {
    if (failure instanceof PermissionApiError && failure.status === 401) {
      setActionError("The change was not saved. Once your session is refreshed, please try again.");
      onUnauthorized(token);
    } else {
      setUncertain(!(failure instanceof PermissionApiError) || failure.outcomeUnknown);
      setActionError(failure instanceof Error ? failure.message : "Could not confirm the change. Close and refresh before retrying.");
    }
  };
  const save = async (input: PermissionCreate) => {
    if (saving || uncertain || !canEdit) return;
    setSaving(true);
    setActionError("");
    const target = { userId: input.userId, doorId: input.doorId };
    setReviewFilter(target);
    try {
      await createPermission(token, input);
      setFormOpen(false);
      setMessage("Permission created. Door enforcement depends on device connectivity and policy.");
      setFilterInput(target);
      setFilter(target);
      refresh();
      window.setTimeout(() => addButton.current?.focus(), 0);
    } catch (failure) {
      handleError(failure);
    } finally {
      setSaving(false);
    }
  };
  const revoke = async () => {
    if (!revoking || saving || uncertain || !canEdit) return;
    setSaving(true);
    setActionError("");
    setReviewFilter({ userId: revoking.userId, doorId: revoking.doorId });
    try {
      await revokePermission(token, revoking.id);
      setRevoking(null);
      setMessage("Permission revoked on the server. A door may not receive the change until it syncs.");
      refresh();
      window.setTimeout(() => addButton.current?.focus(), 0);
    } catch (failure) {
      handleError(failure);
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="content">
      <section className="page-heading">
        <div><p className="eyebrow">PERMISSION MANAGEMENT</p><h2>Access Permissions</h2></div>
        {canEdit && <button ref={addButton} className="primary-button" disabled={loading || !!error} onClick={(event) => {
          returnFocus.current = event.currentTarget; setMessage(""); setActionError(""); setUncertain(false); setFormOpen(true);
        }}>+ Assign access</button>}
      </section>
      <p className="required-note">The server excludes revoked permissions. Validity dates do not guarantee access; user, door, schedule and device policy also apply.</p>
      <form className="permission-toolbar" aria-label="Permission filters" onSubmit={(event) => {
        event.preventDefault();
        const next = { userId: filterInput.userId.trim(), doorId: filterInput.doorId.trim() };
        if ((next.userId && !uuidPattern.test(next.userId)) || (next.doorId && !uuidPattern.test(next.doorId))) {
          setFilterError("Enter a valid user or door UUID.");
          return;
        }
        setFilterError("");
        setCursors([null]);
        setFilter(next);
      }}>
        <label>User ID<input value={filterInput.userId} onChange={(event) => setFilterInput({ ...filterInput, userId: event.target.value })} /></label>
        <label>Door ID<input value={filterInput.doorId} onChange={(event) => setFilterInput({ ...filterInput, doorId: event.target.value })} /></label>
        <div><button className="secondary-button" type="submit">Apply filters</button>{" "}
          <button className="secondary-button" type="button" onClick={() => { setFilterInput({ userId: "", doorId: "" }); setFilter({ userId: "", doorId: "" }); setFilterError(""); setCursors([null]); }}>Reset</button></div>
      </form>
      {filterError && <div className="login-error" role="alert">{filterError}</div>}
      {error && <div className="login-error" role="alert">{error} <button type="button" onClick={refresh}>Retry</button></div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>Permission ID</th><th>User ID</th><th>Door ID</th><th>Valid from</th><th>Valid until</th><th>Schedule</th><th>Actions</th></tr></thead>
          <tbody>{permissions.map((permission) => (
            <tr key={permission.id}>
              <td className="mono">{permission.id}</td>
              <td className="mono">{permission.userId}</td>
              <td className="mono">{permission.doorId}</td>
              <td>{permission.validFrom ? new Date(permission.validFrom).toLocaleString() : "Not specified"}</td>
              <td>{permission.validUntil ? new Date(permission.validUntil).toLocaleString() : "No end"}</td>
              <td>{permission.schedule ? `${permission.schedule.days.join(", ")} ${permission.schedule.startTime}–${permission.schedule.endTime} (${permission.schedule.timezone})` : "24/7 within validity"}</td>
              <td>{canEdit ? <div className="row-actions"><button className="danger-link" type="button" onClick={(event) => {
                returnFocus.current = event.currentTarget; setMessage(""); setActionError(""); setUncertain(false); setRevoking(permission);
              }}>Revoke</button></div> : <span className="no-action">—</span>}</td>
            </tr>
          ))}</tbody>
        </table>
        {loading && <div className="empty-state" role="status">Loading permissions…</div>}
        {!loading && !error && permissions.length === 0 && <div className="empty-state"><strong>No permissions found</strong><span>Try different filters.</span></div>}
      </div>
      <footer className="table-footer">
        <span>Showing {permissions.length} permissions on this page <button type="button" disabled={loading} onClick={refresh}>Refresh</button></span>
        <span className="pager"><button type="button" disabled={loading || cursors.length === 1} onClick={() => setCursors((value) => value.slice(0, -1))}>Previous</button>
          {" "}Page {cursors.length}{" "}
          <button type="button" disabled={loading || !nextCursor} onClick={() => nextCursor && setCursors((value) => [...value, nextCursor])}>Next</button></span>
      </footer>
      {canEdit && formOpen && <PermissionForm token={token} saving={saving} error={actionError} uncertain={uncertain} onUnauthorized={onUnauthorized} onCancel={() => close()} onSave={save} />}
      {canEdit && revoking && (
        <ModalDialog labelId="permission-revoke-title" alert onCancel={() => close()}>
          <div className="modal confirm-modal">
            <div className="warning-icon">!</div><h2 id="permission-revoke-title">Revoke access?</h2>
            <p>Revoke permission {revoking.id} for user {revoking.userId} and door {revoking.doorId}? Outstanding credentials are revoked on the server. A door may not receive the change until it syncs.</p>
            {actionError && <div className="login-error" role="alert">{actionError}</div>}
            <div className="modal-actions"><button className="secondary-button" type="button" disabled={saving} onClick={() => close()}>{uncertain ? "Close and refresh" : "Cancel"}</button>
              <button className="danger-button" type="button" disabled={saving || uncertain} onClick={revoke}>{saving ? "Revoking…" : "Revoke"}</button></div>
          </div>
        </ModalDialog>
      )}
      {message && <button className="toast" type="button" onClick={() => setMessage("")} aria-live="polite">✓ {message}</button>}
    </main>
  );
}

function PermissionForm({ token, saving, error, uncertain, onUnauthorized, onCancel, onSave }: {
  token: string; saving: boolean; error: string; uncertain: boolean;
  onUnauthorized: (token: string) => void; onCancel: () => void; onSave: (input: PermissionCreate) => void;
}) {
  const [users, setUsers] = useState<User[]>([]);
  const [doors, setDoors] = useState<Door[]>([]);
  const [user, setUser] = useState<User | null>(null);
  const [door, setDoor] = useState<Door | null>(null);
  const [userCursors, setUserCursors] = useState<(string | null)[]>([null]);
  const [doorCursors, setDoorCursors] = useState<(string | null)[]>([null]);
  const [userNext, setUserNext] = useState<string | null>(null);
  const [doorNext, setDoorNext] = useState<string | null>(null);
  const [userError, setUserError] = useState("");
  const [doorError, setDoorError] = useState("");
  const [userLoading, setUserLoading] = useState(true);
  const [doorLoading, setDoorLoading] = useState(true);
  const [lookupRevision, setLookupRevision] = useState(0);
  const [validFrom, setValidFrom] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [validationError, setValidationError] = useState("");
  const [discard, setDiscard] = useState(false);
  // A validation message describes the values at the last Save; clear it once the admin changes a field.
  useEffect(() => { setValidationError(""); }, [user, door, validFrom, validUntil]);
  const userCursor = userCursors[userCursors.length - 1];
  const doorCursor = doorCursors[doorCursors.length - 1];
  const start = localDateTime(validFrom);
  const end = localDateTime(validUntil);

  useEffect(() => {
    const controller = new AbortController();
    setUserLoading(true); setUserError(""); setUsers([]); setUserNext(null);
    listUsers(token, { search: "", status: "active", cursor: userCursor }, controller.signal)
      .then((page) => { if (!controller.signal.aborted) { setUsers(page.users); setUserNext(page.nextCursor); } })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof UserApiError && failure.status === 401) onUnauthorized(token);
        else setUserError(failure instanceof Error ? failure.message : "Could not load users.");
      }).finally(() => { if (!controller.signal.aborted) setUserLoading(false); });
    return () => controller.abort();
  }, [token, userCursor, lookupRevision, onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    setDoorLoading(true); setDoorError(""); setDoors([]); setDoorNext(null);
    listDoors(token, doorCursor, controller.signal)
      .then((page) => { if (!controller.signal.aborted) { setDoors(page.doors); setDoorNext(page.nextCursor); } })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof PermissionApiError && failure.status === 401) onUnauthorized(token);
        else setDoorError(failure instanceof Error ? failure.message : "Could not load doors.");
      }).finally(() => { if (!controller.signal.aborted) setDoorLoading(false); });
    return () => controller.abort();
  }, [token, doorCursor, lookupRevision, onUnauthorized]);

  const requestCancel = () => {
    if (saving) return;
    if (uncertain) onCancel();
    else if (user || door || validFrom || validUntil) setDiscard(true);
    else onCancel();
  };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || uncertain || discard) return;
    if (!user || !door || !start || !end) {
      setValidationError("Choose a user, door, and valid local start and end times. Times skipped by daylight saving are not valid.");
    } else if (end <= start) {
      setValidationError("End time must be later than start time.");
    } else {
      setValidationError("");
      onSave({ userId: user.id, doorId: door.id, validFrom: start.toISOString(), validUntil: end.toISOString() });
    }
  };

  return (
    <>
      <ModalDialog labelId="permission-form-title" onCancel={requestCancel} onBackdrop={requestCancel}>
        <form className="modal form-modal" onSubmit={submit} noValidate>
          <div className="modal-header"><div><span className="breadcrumb">Access Permissions / Assign access</span><h2 id="permission-form-title">Assign access</h2></div>
            <button className="icon-button" type="button" aria-label="Close" disabled={saving} onClick={requestCancel}>×</button></div>
          <p className="required-note">Times use this browser's local time zone. Access is 24/7 within the selected validity window.</p>
          <div className="form-grid">
            <label>User *<select value={user?.id ?? ""} disabled={saving || userLoading} onChange={(event) => setUser(users.find((item) => item.id === event.target.value) ?? null)}>
              <option value="">Select active user</option>
              {user && !users.some((item) => item.id === user.id) && <option value={user.id}>{user.fullName} ({user.id})</option>}
              {users.map((item) => <option key={item.id} value={item.id}>{item.fullName} ({item.id})</option>)}
            </select></label>
            <div className="pager"><button type="button" disabled={saving || userLoading || userCursors.length === 1} onClick={() => setUserCursors((value) => value.slice(0, -1))}>Previous users</button>
              {" "}Page {userCursors.length}{" "}<button type="button" disabled={saving || userLoading || !userNext} onClick={() => userNext && setUserCursors((value) => [...value, userNext])}>Next users</button>
              {userLoading && <span role="status"> Loading users…</span>}{userError && <div className="login-error" role="alert">{userError}</div>}</div>
            <label>Door *<select value={door?.id ?? ""} disabled={saving || doorLoading} onChange={(event) => setDoor(doors.find((item) => item.id === event.target.value) ?? null)}>
              <option value="">Select active door</option>
              {door && !doors.some((item) => item.id === door.id) && <option value={door.id}>{door.name} ({door.id})</option>}
              {doors.filter((item) => item.status === "active").map((item) => <option key={item.id} value={item.id}>{item.name} ({item.id})</option>)}
            </select></label>
            <div className="pager"><button type="button" disabled={saving || doorLoading || doorCursors.length === 1} onClick={() => setDoorCursors((value) => value.slice(0, -1))}>Previous doors</button>
              {" "}Page {doorCursors.length}{" "}<button type="button" disabled={saving || doorLoading || !doorNext} onClick={() => doorNext && setDoorCursors((value) => [...value, doorNext])}>Next doors</button>
              {doorLoading && <span role="status"> Loading doors…</span>}{doorError && <div className="login-error" role="alert">{doorError}</div>}</div>
            {(userError || doorError) && <button className="secondary-button" type="button" onClick={() => setLookupRevision((value) => value + 1)}>Retry loading choices</button>}
            <label>Start date and time *<input type="datetime-local" value={validFrom} disabled={saving} onChange={(event) => setValidFrom(event.target.value)} /></label>
            <label>End date and time *<input type="datetime-local" value={validUntil} disabled={saving} onChange={(event) => setValidUntil(event.target.value)} /></label>
          </div>
          {user && door && start && end && <div className="permission-summary"><strong>Confirmation summary</strong><p>Grant {user.fullName} access to {door.name} from {validFrom.replace("T", " ")} until {validUntil.replace("T", " ")} (local time).</p><p>Server times (UTC): {start.toISOString()} to {end.toISOString()}.</p></div>}
          {(validationError || error) && <div className="login-error" role="alert">{validationError || error}</div>}
          <div className="modal-actions"><button className="secondary-button" type="button" disabled={saving} onClick={requestCancel}>{uncertain ? "Close and refresh" : "Cancel"}</button>
            <button className="primary-button" type="submit" disabled={saving || uncertain}>{saving ? "Saving…" : "Save permission"}</button></div>
        </form>
      </ModalDialog>
      {discard && <ModalDialog labelId="discard-permission-title" alert onCancel={() => setDiscard(false)}><div className="modal confirm-modal"><h2 id="discard-permission-title">Discard changes?</h2><p>Your unsaved changes will be lost.</p><div className="modal-actions"><button className="secondary-button" type="button" onClick={() => setDiscard(false)}>Cancel</button><button className="danger-button" type="button" onClick={onCancel}>Discard changes</button></div></div></ModalDialog>}
    </>
  );
}
