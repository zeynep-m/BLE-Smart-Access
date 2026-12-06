import { useEffect, useRef, useState } from "react";
import { monitorAccessLogs, type AccessLog, type LogQuery } from "./accessLogs";

const emptyFilters = { userId: "", doorId: "", date: "", decision: "" } as const;
type Filters = Omit<LogQuery, "cursor">;

function logTime(log: AccessLog) {
  const timestamp = log.timeSource === "server_receipt" ? log.receivedAt : (log.occurredAt ?? log.receivedAt);
  const label = log.timeSource === "server_receipt" || !log.occurredAt ? " (received; access time unknown)" : "";
  return `${new Date(timestamp).toLocaleString()}${label}`;
}

export function AccessRecordsView({ token, onUnauthorized }: {
  token: string;
  onUnauthorized: (token: string) => void;
}) {
  const [filters, setFilters] = useState<Filters>(emptyFilters);
  const [applied, setApplied] = useState<Filters>(emptyFilters);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [logs, setLogs] = useState<AccessLog[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [connection, setConnection] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const monitor = useRef<ReturnType<typeof monitorAccessLogs> | null>(null);
  const cursor = cursors[cursors.length - 1];

  useEffect(() => {
    setLogs([]);
    setNextCursor(null);
    setSelectedId(null);
    setError("");
    setLoading(true);
    const active = monitorAccessLogs(token, { ...applied, cursor }, {
      onConnection: setConnection,
      onLoading: setLoading,
      onPage: (page) => { setLogs(page.logs); setNextCursor(page.nextCursor); },
      onError: setError,
      onUnauthorized: () => onUnauthorized(token),
    });
    monitor.current = active;
    return () => {
      active.stop();
      if (monitor.current === active) monitor.current = null;
    };
  }, [token, applied, cursor, onUnauthorized]);

  const selected = logs.find((log) => log.id === selectedId);
  const apply = (next: Filters) => {
    setCursors([null]);
    setApplied({ ...next, userId: next.userId.trim(), doorId: next.doorId.trim() });
  };

  return (
    <main className="content records-layout">
      <section className="page-heading">
        <div><p className="eyebrow">ACCESS MONITORING</p><h2>Access Records</h2></div>
        <span role="status">{connection === "live" ? "Live updates connected" : connection === "connecting" ? "Connecting to live updates…" : "Live updates disconnected; reconnecting…"}</span>
      </section>
      <form className="records-toolbar" aria-label="Access record filters" onSubmit={(event) => { event.preventDefault(); apply(filters); }}>
        <label>User ID<input value={filters.userId} onChange={(event) => setFilters({ ...filters, userId: event.target.value })} placeholder="UUID" /></label>
        <label>Door ID<input value={filters.doorId} onChange={(event) => setFilters({ ...filters, doorId: event.target.value })} placeholder="UUID" /></label>
        <label>Date<input type="date" value={filters.date} onChange={(event) => setFilters({ ...filters, date: event.target.value })} /></label>
        <label>Result<select value={filters.decision} onChange={(event) => setFilters({ ...filters, decision: event.target.value as Filters["decision"] })}><option value="">All</option><option value="GRANTED">Granted</option><option value="DENIED">Denied</option></select></label>
        <button className="primary-button filter-apply" type="submit">Apply</button>
        <button className="secondary-button" type="button" onClick={() => { setFilters(emptyFilters); apply(emptyFilters); }}>Reset</button>
        <button className="secondary-button" type="button" onClick={() => monitor.current?.refresh()}>Refresh</button>
      </form>
      {connection === "reconnecting" && <div className="login-error" role="alert">Live updates are unavailable. Records may be out of date until reconnected.</div>}
      {error && <div className="login-error" role="alert">{error} <button type="button" onClick={() => monitor.current?.refresh()}>Retry</button></div>}
      <div className={`records-grid${selected ? "" : " records-grid-full"}`}>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Time</th><th>User</th><th>Door</th><th>Result</th><th>Risk</th><th></th></tr></thead>
            <tbody>{logs.map((log) => <tr key={log.id} className={selectedId === log.id ? "selected-row" : ""}>
              <td className="mono">{logTime(log)}</td>
              <td><strong>{log.userName ?? "Unknown"}</strong><span className="department mono">{log.userId ?? "—"}</span></td>
              <td><strong>{log.doorName ?? "Unknown"}</strong><span className="department mono">{log.doorId ?? "—"}</span></td>
              <td><span className={`record-result ${log.decision.toLowerCase()}`}>{log.decision === "GRANTED" ? "Granted" : "Denied"}</span></td>
              <td>{log.riskScore === null ? "—" : log.riskScore.toFixed(3)}</td>
              <td><button className="detail-button" type="button" onClick={() => setSelectedId(log.id)}>Details</button></td>
            </tr>)}</tbody>
          </table>
          {loading && <div className="empty-state" role="status">Loading access records…</div>}
          {!loading && !error && logs.length === 0 && <div className="empty-state"><strong>No access records match your filters</strong><span>Try different filters.</span></div>}
        </div>
        {selected && <aside className="record-detail" aria-label="Access record details">
          <div className="detail-header"><p>Record details</p><button type="button" aria-label="Close details" onClick={() => setSelectedId(null)}>×</button></div>
          <dl>
            <div><dt>Record ID</dt><dd className="mono">{selected.id}</dd></div>
            <div><dt>User</dt><dd>{selected.userName ?? "Unknown"} ({selected.userId ?? "—"})</dd></div>
            <div><dt>Door</dt><dd>{selected.doorName ?? "Unknown"} ({selected.doorId ?? "—"})</dd></div>
            <div><dt>Time</dt><dd>{logTime(selected)}</dd></div>
            <div><dt>Result</dt><dd>{selected.decision}</dd></div>
            <div><dt>Reason</dt><dd>{selected.reasonCode}</dd></div>
            <div><dt>Source</dt><dd>{selected.source === "device" ? "Door" : "Credential issuance"}</dd></div>
            <div><dt>Review status</dt><dd>{selected.reviewStatus}</dd></div>
            <div><dt>Risk score</dt><dd>{selected.riskScore === null ? "Not scored" : selected.riskScore.toFixed(3)}</dd></div>
          </dl>
          <p className="read-only-note">Read only. Records cannot be edited.</p>
        </aside>}
      </div>
      <footer className="table-footer">
        <span>{loading ? "Loading…" : `Showing ${logs.length} records on this page`}</span>
        <span><button type="button" disabled={loading || cursors.length === 1} onClick={() => setCursors((value) => value.slice(0, -1))}>Previous</button>
          {" "}Page {cursors.length}{" "}
          <button type="button" disabled={loading || !nextCursor} onClick={() => nextCursor && setCursors((value) => [...value, nextCursor])}>Next</button></span>
      </footer>
    </main>
  );
}
