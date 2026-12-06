import { useEffect, useState } from "react";
import { AccessLogError, listAccessLogs, type AccessLog } from "./accessLogs";
import { DashboardError, getDashboardSummary, type DashboardSummary } from "./dashboard";

export function DashboardView({ token, onUnauthorized }: {
  token: string;
  onUnauthorized: (token: string) => void;
}) {
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [logs, setLogs] = useState<AccessLog[] | null>(null);
  const [summaryError, setSummaryError] = useState("");
  const [logsError, setLogsError] = useState("");
  const [revision, setRevision] = useState(0);
  const [summaryDate, setSummaryDate] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setSummary(null);
    setLogs(null);
    setSummaryError("");
    setLogsError("");
    const now = new Date();
    setSummaryDate(now.toLocaleDateString());
    getDashboardSummary(token, controller.signal, now).then((value) => {
      if (!controller.signal.aborted) setSummary(value);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof DashboardError && error.status === 401) onUnauthorized(token);
      else setSummaryError(error instanceof Error ? error.message : "Could not load the dashboard summary.");
    });
    listAccessLogs(token, { userId: "", doorId: "", date: "", decision: "", cursor: null }, controller.signal).then((page) => {
      if (!controller.signal.aborted) setLogs(page.logs.slice(0, 5));
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof AccessLogError && error.status === 401) onUnauthorized(token);
      else setLogsError(error instanceof Error ? error.message : "Could not load recent activity.");
    });
    return () => controller.abort();
  }, [token, onUnauthorized, revision]);

  return (
    <main className="content">
      <section className="page-heading">
        <div><p className="eyebrow">OVERVIEW</p><h2>Dashboard</h2></div>
        <button className="secondary-button" type="button" onClick={() => setRevision((value) => value + 1)}>Refresh</button>
      </section>
      {summaryError ? <div className="login-error" role="alert">{summaryError}</div> : !summary ?
        <p role="status">Loading dashboard summary…</p> : <>
          <div className="dashboard-cards">
            <section><span>Active users</span><strong>{summary.activeUsers}</strong></section>
            <section><span>Active doors</span><strong>{summary.activeDoors}</strong></section>
            <section><span>Currently valid permissions</span><strong>{summary.activePermissions}</strong></section>
          </div>
          <p className="read-only-note">Permissions are active within their validity dates; schedules and other access checks are not evaluated here.</p>
          <section className="dashboard-today">
            <h3>Access records for {summaryDate}</h3>
            <strong>{summary.records}</strong>
            <p>{summary.granted} granted · {summary.denied} denied</p>
            <p>Browser local day. Includes credential decisions and door events; these may describe the same attempt and do not necessarily confirm an unlock.</p>
          </section>
        </>}
      <section className="dashboard-activity">
        <div className="page-heading"><h3>Recent activity</h3><a href="#records">View access records</a></div>
        {logsError ? <div className="login-error" role="alert">{logsError}</div> : logs === null ?
          <p role="status">Loading recent activity…</p> : logs.length === 0 ?
            <div className="empty-state"><strong>No access records yet</strong></div> :
            <div className="table-wrap"><table>
              <thead><tr><th>Time</th><th>User</th><th>Door</th><th>Result</th><th>Source</th></tr></thead>
              <tbody>{logs.map((log) => <tr key={log.id}>
                <td>{new Date(log.timeSource === "server_receipt" ? log.receivedAt : (log.occurredAt ?? log.receivedAt)).toLocaleString()}
                  {(log.timeSource === "server_receipt" || !log.occurredAt) && <span className="department">Received; access time unknown</span>}</td>
                <td>{log.userName ?? "Unknown"}</td><td>{log.doorName ?? "Unknown"}</td>
                <td><span className={`record-result ${log.decision.toLowerCase()}`}>{log.decision === "GRANTED" ? "Granted" : "Denied"}</span></td>
                <td>{log.source === "device" ? "Door" : "Credential decision"}</td>
              </tr>)}</tbody>
            </table></div>}
      </section>
      <section className="dashboard-shortcuts">
        <h3>Shortcuts</h3>
        <a href="#users">Manage users</a><a href="#permissions">Manage permissions</a><a href="#records">Access records</a><a href="#assistant">Ask assistant</a>
      </section>
    </main>
  );
}
