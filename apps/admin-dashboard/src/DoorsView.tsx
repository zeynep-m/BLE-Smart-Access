import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  activateDoor, createDoor, deactivateDoor, DEVICE_ID_PATTERN, DoorApiError, listDoors, RSSI_MAX, RSSI_MIN, updateDoor,
  type Door, type DoorCreate, type DoorRegistration, type DoorStatus, type DoorUpdate, type OfflineMode,
} from "./doors";
import { holdNavigation } from "./navigationGuard";
import { ModalDialog } from "./UsersView";

// ADR-0003: "enabled" verifies offline and flags the access for review; "disabled" refuses while the door is offline.
const OFFLINE_LABEL: Record<OfflineMode, string> = { enabled: "Allowed, flagged for review", disabled: "Refused" };
// Firmware Wi-Fi sync does not exist yet, so a saved setting cannot reach the door.
const SYNC_NOTE = "Offline mode and the signal threshold apply at the door's next sync. Doors cannot sync yet, so changes do not reach the door until sync is available.";

type Props = { token: string; canEdit: boolean; onUnauthorized: (token: string) => void };

export function DoorsView({ token, canEdit, onUnauthorized }: Props) {
  const [doors, setDoors] = useState<Door[]>([]);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<"" | DoorStatus>("");
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<Door | null>(null);
  const [deactivating, setDeactivating] = useState<Door | null>(null);
  const [activating, setActivating] = useState<Door | null>(null);
  const [adding, setAdding] = useState(false);
  const [registration, setRegistration] = useState<DoorRegistration | null>(null);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [message, setMessage] = useState("");
  const returnFocus = useRef<HTMLElement | null>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const cursor = cursors[cursors.length - 1];
  // Stay on Doors while a registration is pending or its one-time key is shown (browser Back included).
  const holdPage = (adding && saving) || registration !== null;

  useEffect(() => {
    if (!holdPage) return;
    holdNavigation("#doors");
    return () => holdNavigation(null);
  }, [holdPage]);

  useLayoutEffect(() => {
    if (!editing && !deactivating && !activating && !adding && !registration && returnFocus.current) {
      const target = returnFocus.current.isConnected ? returnFocus.current : refreshButton.current;
      target?.focus();
      returnFocus.current = null;
    }
  }, [editing, deactivating, activating, adding, registration]);

  useEffect(() => {
    if (!canEdit) {
      setEditing(null);
      setDeactivating(null);
      setActivating(null);
      setAdding(false);
    }
  }, [canEdit]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setDoors([]);
    setNextCursor(null);
    listDoors(token, { search, status, cursor }, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        setDoors(page.doors);
        setNextCursor(page.nextCursor);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof DoorApiError && failure.status === 401) onUnauthorized(token);
        else setError(failure instanceof Error ? failure.message : "Could not load doors.");
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [token, search, status, cursor, revision, onUnauthorized]);

  const refresh = () => {
    if (returnFocus.current) returnFocus.current = refreshButton.current;
    setCursors([null]);
    setRevision((value) => value + 1);
  };
  const handleError = (failure: unknown) => {
    if (failure instanceof DoorApiError && failure.status === 401) {
      setActionError("The change was not saved. Once your session is refreshed, please try again.");
      onUnauthorized(token);
    } else {
      setUncertain(!(failure instanceof DoorApiError) || failure.outcomeUnknown);
      setActionError(failure instanceof Error ? failure.message : "Could not confirm the change. Close and refresh before retrying.");
    }
  };
  const close = () => {
    if (saving) return;
    if (uncertain) refresh();
    setEditing(null);
    setDeactivating(null);
    setActivating(null);
    setAdding(false);
  };
  const register = async (input: DoorCreate) => {
    if (!adding || !canEdit || saving || uncertain) return;
    setSaving(true);
    setActionError("");
    try {
      const result = await createDoor(token, input);
      setAdding(false);
      setRegistration(result);
      refresh();
    } catch (failure) {
      handleError(failure);
    } finally {
      setSaving(false);
    }
  };
  const save = async (input: DoorUpdate) => {
    if (!editing || !canEdit || saving || uncertain) return;
    setSaving(true);
    setActionError("");
    try {
      await updateDoor(token, editing.id, input);
      setEditing(null);
      setMessage("Door saved.");
      refresh();
    } catch (failure) {
      handleError(failure);
    } finally {
      setSaving(false);
    }
  };
  const deactivate = async () => {
    if (!deactivating || !canEdit || saving || uncertain) return;
    setSaving(true);
    setActionError("");
    try {
      await deactivateDoor(token, deactivating.id);
      setDeactivating(null);
      setMessage("Door deactivated.");
      refresh();
    } catch (failure) {
      handleError(failure);
    } finally {
      setSaving(false);
    }
  };
  const activate = async (deviceId: string) => {
    if (!activating || !canEdit || saving || uncertain) return;
    setSaving(true);
    setActionError("");
    try {
      await activateDoor(token, activating.id, deviceId);
      setActivating(null);
      setMessage("Door activated.");
      refresh();
    } catch (failure) {
      handleError(failure);
    } finally {
      setSaving(false);
    }
  };
  const openAction = (target: HTMLElement) => {
    returnFocus.current = target;
    setActionError("");
    setUncertain(false);
  };

  return (
    <main className="content">
      <section className="page-heading">
        <div><p className="eyebrow">DOOR MANAGEMENT</p><h2>Doors</h2></div>
        {canEdit && <button className="primary-button" type="button" onClick={(event) => { openAction(event.currentTarget); setAdding(true); }}>+ Add door</button>}
      </section>
      <form className="toolbar" aria-label="Door filters" onSubmit={(event) => {
        event.preventDefault();
        setCursors([null]);
        setSearch(searchInput.trim());
      }}>
        <label className="search-field"><span className="sr-only">Search doors by ID, name or location</span>
          <input value={searchInput} maxLength={160} onChange={(event) => setSearchInput(event.target.value)} placeholder="Search ID, name or location" />
        </label>
        <button className="secondary-button" type="submit">Search</button>
        <label className="filter-field">Status
          <select value={status} onChange={(event) => { setStatus(event.target.value as "" | DoorStatus); setCursors([null]); }}>
            <option value="">All</option><option value="active">Active</option><option value="disabled">Inactive</option><option value="maintenance">Maintenance</option>
          </select>
        </label>
        <button ref={refreshButton} className="secondary-button" type="button" onClick={refresh}>Refresh</button>
      </form>
      {error && <div className="login-error" role="alert">{error} <button type="button" onClick={refresh}>Retry</button></div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>Door ID</th><th>Name</th><th>Location</th><th>Offline access</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>{doors.map((door) => <tr key={door.id}>
            <td className="mono">{door.id}{door.deviceId && <span className="department">{door.deviceId}</span>}</td>
            <td><strong>{door.name}</strong></td><td>{door.location || "—"}</td>
            <td>{OFFLINE_LABEL[door.offlineMode]}</td>
            <td><span className={`status ${door.status === "active" ? "active" : "inactive"}`}><span aria-hidden="true">●</span>{door.status === "active" ? "Active" : door.status === "disabled" ? "Inactive" : "Maintenance"}</span></td>
            <td>{canEdit ? <div className="row-actions">
              <button type="button" onClick={(event) => { openAction(event.currentTarget); setEditing(door); }}>Edit</button>
              {/* Deactivate while the door or its device is still active (a PATCH disable keeps the device);
                  once both are off, the door can only come back with a newly provisioned device. */}
              {door.status !== "disabled" || door.deviceActive
                ? <button className="danger-link" type="button" onClick={(event) => { openAction(event.currentTarget); setDeactivating(door); }}>Deactivate</button>
                : <button type="button" onClick={(event) => { openAction(event.currentTarget); setActivating(door); }}>Activate</button>}
            </div> : <span className="no-action">—</span>}</td>
          </tr>)}</tbody>
        </table>
        {loading && <div className="empty-state" role="status">Loading doors…</div>}
        {!loading && !error && doors.length === 0 && <div className="empty-state"><strong>No doors found</strong><span>Try a different search or status.</span></div>}
      </div>
      <footer className="table-footer">
        <span>{loading ? "Loading…" : `Showing ${doors.length} doors on this page`}</span>
        <span className="pager"><button type="button" disabled={loading || cursors.length === 1} onClick={() => setCursors((value) => value.slice(0, -1))}>Previous</button>
          {" "}Page {cursors.length}{" "}
          <button type="button" disabled={loading || !nextCursor} onClick={() => nextCursor && setCursors((value) => [...value, nextCursor])}>Next</button></span>
      </footer>
      {canEdit && editing && <DoorForm key={editing.id} door={editing} saving={saving} error={actionError} uncertain={uncertain} onCancel={close} onSave={save} />}
      {canEdit && deactivating && <ModalDialog labelId="deactivate-door-title" alert onCancel={close}>
        <div className="modal confirm-modal">
          <div className="warning-icon">!</div><h2 id="deactivate-door-title">Deactivate door?</h2>
          <p>{deactivating.name} will be disabled, its registered device revoked, and outstanding credentials revoked on the server. Reactivation requires device provisioning.</p>
          <p>Changes may not immediately reach an offline door; deactivation alone does not guarantee that it is secure.</p>
          {actionError && <div className="login-error" role="alert">{actionError}</div>}
          <div className="modal-actions"><button className="secondary-button" type="button" disabled={saving} onClick={close}>{uncertain ? "Close and refresh" : "Cancel"}</button><button className="danger-button" type="button" disabled={saving || uncertain} onClick={deactivate}>{saving ? "Deactivating…" : "Deactivate"}</button></div>
        </div>
      </ModalDialog>}
      {canEdit && adding && <AddDoorForm saving={saving} error={actionError} uncertain={uncertain} onCancel={close} onRegister={register} />}
      {registration && <RegistrationDialog registration={registration} onDone={() => { setRegistration(null); setMessage("Door registered."); }} />}
      {canEdit && activating && <ActivateDialog key={activating.id} door={activating} saving={saving} error={actionError} uncertain={uncertain} onCancel={close} onActivate={activate} />}
      {message && <button className="toast" type="button" onClick={() => setMessage("")} aria-live="polite">✓ {message}</button>}
    </main>
  );
}

function DoorForm({ door, saving, error, uncertain, onCancel, onSave }: {
  door: Door; saving: boolean; error: string; uncertain: boolean;
  onCancel: () => void; onSave: (input: DoorUpdate) => void;
}) {
  const [name, setName] = useState(door.name);
  const [location, setLocation] = useState(door.location ?? "");
  const [offlineMode, setOfflineMode] = useState<OfflineMode>(door.offlineMode);
  const [rssi, setRssi] = useState(String(door.rssiThreshold));
  const [validationError, setValidationError] = useState("");
  const [discardOpen, setDiscardOpen] = useState(false);
  const rssiValue = /^-?\d+$/.test(rssi.trim()) ? Number(rssi.trim()) : NaN;
  const rssiValid = Number.isInteger(rssiValue) && rssiValue >= RSSI_MIN && rssiValue <= RSSI_MAX;
  const changes: DoorUpdate = {};
  if (name.trim() !== door.name) changes.name = name.trim();
  if (location.trim() !== (door.location ?? "")) changes.location = location.trim();
  if (offlineMode !== door.offlineMode) changes.offlineMode = offlineMode;
  if (rssi.trim() !== String(door.rssiThreshold)) changes.rssiThreshold = rssiValue;
  const dirty = name !== door.name || location !== (door.location ?? "") || offlineMode !== door.offlineMode ||
    rssi !== String(door.rssiThreshold);
  const cancel = () => {
    if (saving) return;
    if (uncertain || !dirty) onCancel();
    else setDiscardOpen(true);
  };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || uncertain || discardOpen) return;
    if (!name.trim() || name.trim().length > 80) setValidationError("Name must be between 1 and 80 characters.");
    else if (location.trim().length > 160) setValidationError("Location must be at most 160 characters.");
    else if (!rssiValid) setValidationError(`Signal threshold must be a whole number from ${RSSI_MIN} to ${RSSI_MAX} dBm.`);
    else if (Object.keys(changes).length) {
      setValidationError("");
      onSave(changes);
    }
  };
  return <>
    <ModalDialog labelId="door-form-title" onCancel={cancel} onBackdrop={cancel}>
      <form className="modal form-modal" onSubmit={submit} noValidate>
        <div className="modal-header"><div><span className="breadcrumb">Doors / Edit door</span><h2 id="door-form-title">Edit door</h2></div><button className="icon-button" type="button" aria-label="Close" disabled={saving} onClick={cancel}>×</button></div>
        <p className="required-note">Fields marked * are required. Door identity and device provisioning cannot be changed here.</p>
        <div className="form-grid">
          <label>Door ID<input value={door.id} disabled /></label>
          <label>Name *<input value={name} maxLength={80} disabled={saving} onChange={(event) => setName(event.target.value)} /></label>
          <label>Location<input value={location} maxLength={160} disabled={saving} onChange={(event) => setLocation(event.target.value)} /></label>
          <label>Offline mode
            <select value={offlineMode} disabled={saving} onChange={(event) => setOfflineMode(event.target.value as OfflineMode)}>
              <option value="enabled">Allow offline access, flag it for review</option>
              <option value="disabled">Refuse access while the door is offline</option>
            </select>
          </label>
          <label>Signal threshold (dBm)
            <input type="number" inputMode="numeric" min={RSSI_MIN} max={RSSI_MAX} step={1} value={rssi} disabled={saving}
              onChange={(event) => setRssi(event.target.value)} />
          </label>
          <label>Power-loss behaviour<input value={door.failMode === "fail_secure" ? "Fail-secure (stays locked)" : "Fail-safe (unlocks)"} disabled /></label>
        </div>
        <p className="required-note">{SYNC_NOTE} Power-loss behaviour is fixed by the lock wiring and awaits the advisor's decision (AD-T2).</p>
        {(validationError || error) && <div className="login-error" role="alert">{validationError || error}</div>}
        <div className="modal-actions"><button className="secondary-button" type="button" disabled={saving} onClick={cancel}>{uncertain ? "Close and refresh" : "Cancel"}</button><button className="primary-button" type="submit" disabled={saving || uncertain || Object.keys(changes).length === 0}>{saving ? "Saving…" : "Save door"}</button></div>
      </form>
    </ModalDialog>
    {discardOpen && <ModalDialog labelId="discard-door-title" alert onCancel={() => setDiscardOpen(false)}><div className="modal confirm-modal"><div className="warning-icon">!</div><h2 id="discard-door-title">Discard changes?</h2><p>Your unsaved door changes will be lost.</p><div className="modal-actions"><button className="secondary-button" type="button" onClick={() => setDiscardOpen(false)}>Cancel</button><button className="danger-button" type="button" onClick={onCancel}>Discard changes</button></div></div></ModalDialog>}
  </>;
}

function ActivateDialog({ door, saving, error, uncertain, onCancel, onActivate }: {
  door: Door; saving: boolean; error: string; uncertain: boolean;
  onCancel: () => void; onActivate: (deviceId: string) => void;
}) {
  const [deviceId, setDeviceId] = useState("");
  const [validationError, setValidationError] = useState("");
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || uncertain) return;
    const value = deviceId.trim().toUpperCase();
    if (!DEVICE_ID_PATTERN.test(value)) setValidationError("Enter a device ID like ACD-0001.");
    else if (value === door.deviceId) setValidationError("This device was revoked and cannot be reused. Enter the ID of a newly provisioned device.");
    else {
      setValidationError("");
      onActivate(value);
    }
  };
  return <ModalDialog labelId="activate-door-title" onCancel={onCancel} onBackdrop={onCancel}>
    <form className="modal form-modal" onSubmit={submit} noValidate>
      <div className="modal-header"><div><span className="breadcrumb">Doors / Activate door</span><h2 id="activate-door-title">Activate door?</h2></div><button className="icon-button" type="button" aria-label="Close" disabled={saving} onClick={onCancel}>×</button></div>
      <p className="required-note">{door.name}'s previous device{door.deviceId ? ` (${door.deviceId})` : ""} was revoked and cannot be registered again. Activate the door with the ID of a newly provisioned device that holds this door's key.</p>
      <div className="form-grid">
        <label>New device ID *<input value={deviceId} placeholder="ACD-0001" maxLength={8} disabled={saving} onChange={(event) => { setDeviceId(event.target.value); setValidationError(""); }} /></label>
      </div>
      {(validationError || error) && <div className="login-error" role="alert">{validationError || error}</div>}
      <div className="modal-actions"><button className="secondary-button" type="button" disabled={saving} onClick={onCancel}>{uncertain ? "Close and refresh" : "Cancel"}</button><button className="primary-button" type="submit" disabled={saving || uncertain}>{saving ? "Activating…" : "Activate door"}</button></div>
    </form>
  </ModalDialog>;
}

function AddDoorForm({ saving, error, uncertain, onCancel, onRegister }: {
  saving: boolean; error: string; uncertain: boolean;
  onCancel: () => void; onRegister: (input: DoorCreate) => void;
}) {
  const [name, setName] = useState("");
  const [location, setLocation] = useState("");
  const [deviceId, setDeviceId] = useState("");
  const [offlineMode, setOfflineMode] = useState<OfflineMode>("enabled");
  const [rssi, setRssi] = useState("-70");
  const [validationError, setValidationError] = useState("");
  const [discardOpen, setDiscardOpen] = useState(false);
  const dirty = name !== "" || location !== "" || deviceId !== "" || offlineMode !== "enabled" || rssi !== "-70";
  const cancel = () => {
    if (saving) return;
    if (uncertain || !dirty) onCancel();
    else setDiscardOpen(true);
  };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || uncertain || discardOpen) return;
    const device = deviceId.trim().toUpperCase();
    const rssiValue = /^-?\d+$/.test(rssi.trim()) ? Number(rssi.trim()) : NaN;
    if (!name.trim() || name.trim().length > 80) setValidationError("Name must be between 1 and 80 characters.");
    else if (location.trim().length > 160) setValidationError("Location must be at most 160 characters.");
    else if (!DEVICE_ID_PATTERN.test(device)) setValidationError("Enter a device ID like ACD-0001.");
    else if (!Number.isInteger(rssiValue) || rssiValue < RSSI_MIN || rssiValue > RSSI_MAX) setValidationError(`Signal threshold must be a whole number from ${RSSI_MIN} to ${RSSI_MAX} dBm.`);
    else {
      setValidationError("");
      onRegister({ name: name.trim(), ...(location.trim() ? { location: location.trim() } : {}), deviceId: device, offlineMode, rssiThreshold: rssiValue });
    }
  };
  useUnloadGuard(saving);
  const edit = (setter: (value: string) => void) => (event: React.ChangeEvent<HTMLInputElement>) => { setter(event.target.value); setValidationError(""); };
  return <>
    <ModalDialog labelId="add-door-title" onCancel={cancel} onBackdrop={cancel}>
      <form className="modal form-modal" onSubmit={submit} noValidate>
        <div className="modal-header"><div><span className="breadcrumb">Doors / Add door</span><h2 id="add-door-title">Add door</h2></div><button className="icon-button" type="button" aria-label="Close" disabled={saving} onClick={cancel}>×</button></div>
        <p className="required-note">Fields marked * are required. The door and its device are registered together; the door key for provisioning the board is shown once afterwards.</p>
        <div className="form-grid">
          <label>Name *<input value={name} maxLength={80} disabled={saving} onChange={edit(setName)} /></label>
          <label>Location<input value={location} maxLength={160} disabled={saving} onChange={edit(setLocation)} /></label>
          <label>Device ID *<input value={deviceId} placeholder="ACD-0001" maxLength={8} disabled={saving} onChange={edit(setDeviceId)} /></label>
          <label className="wide-field">Offline mode
            <select value={offlineMode} disabled={saving} onChange={(event) => setOfflineMode(event.target.value as OfflineMode)}>
              <option value="enabled">Allow offline access, flag it for review</option>
              <option value="disabled">Refuse access while the door is offline</option>
            </select>
          </label>
          <label>Signal threshold (dBm)
            <input type="number" inputMode="numeric" min={RSSI_MIN} max={RSSI_MAX} step={1} value={rssi} disabled={saving} onChange={edit(setRssi)} />
          </label>
        </div>
        <p className="required-note">New doors are fail-secure (they stay locked without power). {SYNC_NOTE}</p>
        {(validationError || error) && <div className="login-error" role="alert">{validationError || error}</div>}
        <div className="modal-actions"><button className="secondary-button" type="button" disabled={saving} onClick={cancel}>{uncertain ? "Close and refresh" : "Cancel"}</button><button className="primary-button" type="submit" disabled={saving || uncertain}>{saving ? "Registering…" : "Register door"}</button></div>
      </form>
    </ModalDialog>
    {discardOpen && <ModalDialog labelId="discard-add-door-title" alert onCancel={() => setDiscardOpen(false)}><div className="modal confirm-modal"><div className="warning-icon">!</div><h2 id="discard-add-door-title">Discard new door?</h2><p>The door has not been registered. Your entries will be lost.</p><div className="modal-actions"><button className="secondary-button" type="button" onClick={() => setDiscardOpen(false)}>Cancel</button><button className="danger-button" type="button" onClick={onCancel}>Discard</button></div></div></ModalDialog>}
  </>;
}

// The door key is returned once and never stored by the backend, so the dialog only closes after the
// administrator confirms that the provisioning values were saved.
function RegistrationDialog({ registration, onDone }: { registration: DoorRegistration; onDone: () => void }) {
  const [stored, setStored] = useState(false);
  const [copied, setCopied] = useState("");
  const { door, bleId, doorKey } = registration;
  useUnloadGuard(true);
  const deviceRef = deviceRefFor(door.deviceId);
  // A complete provision/door.csv (see firmware/esp32-c3/provision/door.csv.example).
  const csv = ["key,type,encoding,value", "door,namespace,,", `door_ble_id,data,u32,${bleId}`,
    `device_ref,data,u32,${deviceRef ?? "<device_ref>"}`, `door_key,data,hex2bin,${doorKey}`].join("\n") + "\n";
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(csv);
      setCopied("Copied.");
    } catch {
      setCopied("Copy failed. Select the values and copy them manually.");
    }
  };
  const done = () => { if (stored) onDone(); };
  return <ModalDialog labelId="door-registered-title" alert onCancel={done}>
    <div className="modal form-modal">
      <div className="modal-header"><div><span className="breadcrumb">Doors / Add door</span><h2 id="door-registered-title">Door registered</h2></div></div>
      <p className="required-note">Provision the board for {door.name} with these values (<span className="mono">provision/door.csv</span>). The firmware device_ref is the number in the device ID.{deviceRef === null ? " This device ID has no usable number, so choose a unique non-zero device_ref yourself." : ""} The door key is shown only now; it cannot be displayed again. Keep it private.</p>
      <div className="form-grid">
        <label className="wide-field">Door bleId<input className="mono" value={String(bleId)} readOnly /></label>
        <label>Device ID<input className="mono" value={door.deviceId ?? ""} readOnly /></label>
        <label>Firmware device_ref<input className="mono" value={deviceRef === null ? "" : String(deviceRef)} readOnly /></label>
        <label className="wide-field">Door key<input className="mono" value={doorKey} readOnly onFocus={(event) => event.currentTarget.select()} /></label>
      </div>
      <div className="modal-actions"><button className="secondary-button" type="button" onClick={copy}>Copy provisioning values</button></div>
      {copied && <p className="required-note" role="status">{copied}</p>}
      <label className="checkbox-row"><input type="checkbox" checked={stored} onChange={(event) => setStored(event.target.checked)} /> I have stored the door key for provisioning.</label>
      <div className="modal-actions"><button className="primary-button" type="button" disabled={!stored} onClick={done}>Done</button></div>
    </div>
  </ModalDialog>;
}

// The firmware needs a non-zero u32 device_ref; the backend stores the device ID (ACD-0002), so the board
// uses its number (2). ACD-0000 has no usable number.
function deviceRefFor(deviceId: string | null): number | null {
  const match = deviceId ? /^ACD-([0-9]{4})$/.exec(deviceId) : null;
  const value = match ? Number(match[1]) : 0;
  return value > 0 ? value : null;
}

// Warns before a reload or closing the tab while a registration is pending or its one-time key is shown.
function useUnloadGuard(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [active]);
}
