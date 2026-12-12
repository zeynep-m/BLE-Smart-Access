import { useEffect, useRef, useState } from "react";
import { askAssistant, AssistantError, type AssistantAnswer } from "./assistant";

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

export function AssistantView({ token, onUnauthorized, canUse }: {
  token: string;
  onUnauthorized: (token: string) => void;
  canUse: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [question, setQuestion] = useState("");
  const [result, setResult] = useState<{ question: string; answer: AssistantAnswer } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [sessionError, setSessionError] = useState("");
  const request = useRef<AbortController | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const questionInput = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) {
      element.show();
      questionInput.current?.focus();
    } else if (!open && element.open) {
      element.close();
      launcher.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (request.current) {
      request.current.abort();
      request.current = null;
      setLoading(false);
      if (canUse) setSessionError("Your session changed while the assistant was answering. Please ask again.");
    }
    if (!canUse) {
      setOpen(false);
      setSessionError("");
    }
  }, [token, canUse]);

  useEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, []);

  const close = () => {
    setOpen(false);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (request.current) return;
    setSessionError("");
    const text = question.trim();
    if (!text || text.length > 1000) {
      setError("Enter a question of 1 to 1000 characters.");
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setResult(null);
    setError("");
    setLoading(true);
    try {
      const answer = await askAssistant(token, text, controller.signal);
      if (!controller.signal.aborted) {
        setResult({ question: text, answer });
        setQuestion("");
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof AssistantError && failure.status === 401) {
        setSessionError("The assistant could not answer because your session was rejected. Please ask again after your session is refreshed.");
        onUnauthorized(token);
      } else {
        setError(failure instanceof Error ? failure.message : "Could not get an assistant response.");
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
      }
    }
  };

  const columns = result ? [...new Set(result.answer.data.flatMap((row) => Object.keys(row)))] : [];
  if (!canUse) return null;

  return (
    <>
      <button
        ref={launcher}
        className="assistant-launcher"
        type="button"
        hidden={open}
        aria-label="Ask the access assistant"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="assistant-panel"
        onClick={() => { setError(""); setOpen(true); }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M4 5.75A2.75 2.75 0 0 1 6.75 3h10.5A2.75 2.75 0 0 1 20 5.75v7.5A2.75 2.75 0 0 1 17.25 16H11l-5.5 4v-4.1A2.75 2.75 0 0 1 4 13.25z" />
          <path d="M8 8h8M8 11.5h5" />
        </svg>
      </button>
      <dialog
        ref={dialog}
        id="assistant-panel"
        className="assistant-panel"
        aria-labelledby="assistant-title"
        onCancel={(event) => { event.preventDefault(); close(); }}
        onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); close(); } }}
        onClose={() => { if (open) setOpen(false); }}
      >
        <header className="assistant-header">
          <div><p className="eyebrow">ACCESS INSIGHTS</p><h2 id="assistant-title">Ask the assistant</h2></div>
          <button className="icon-button" type="button" aria-label="Close assistant" onClick={close}>×</button>
        </header>
        <div className="assistant-panel-body">
          <p className="read-only-note">Each question is independent. A new question replaces the previous answer; the assistant does not remember earlier questions. It is read-only and cannot control doors.</p>
          <p className="read-only-note">Questions may be sent to a configured external model. Avoid sensitive information. Time windows may use the latest recorded event as their reference, and records can include both credential decisions and door events.</p>
          {loading && <p role="status">Waiting for the assistant…</p>}
          {error && <div className="login-error" role="alert">{error}</div>}
          {sessionError && <div className="login-error" role="alert">{sessionError}</div>}
          {result && <section className="assistant-answer" aria-label="Assistant response">
            <h3>Your question</h3><p className="assistant-text">{result.question}</p>
            <h3>Answer</h3><p className="assistant-text">{result.answer.answer}</p>
            {result.answer.grounded === false && <p className="login-error" role="alert">The assistant could not ground this answer in the function results. Do not rely on it without checking the records.</p>}
            {result.answer.grounded === undefined && <p className="read-only-note">The assistant did not provide a grounding status.</p>}
            {result.answer.functionsUsed.length > 0 && <p className="read-only-note">Functions used: {result.answer.functionsUsed.join(", ")}</p>}
            {result.answer.data.length > 0 && columns.length > 0 && <div className="table-wrap">
              <table><thead><tr>{columns.map((column) => <th key={column}>{column}</th>)}</tr></thead>
                <tbody>{result.answer.data.map((row, index) => <tr key={index}>{columns.map((column) => <td key={column}>{formatValue(row[column])}</td>)}</tr>)}</tbody>
              </table>
            </div>}
          </section>}
        </div>
        <form className="assistant-form" onSubmit={submit}>
          <label htmlFor="assistant-question">Your question</label>
          <textarea ref={questionInput} id="assistant-question" value={question} onChange={(event) => setQuestion(event.target.value)} maxLength={1000} rows={3} placeholder="How many accesses were denied in the last 24 hours?" disabled={loading} />
          <div className="assistant-actions"><span>{question.length}/1000</span><button className="primary-button" type="submit" disabled={loading || !question.trim()}>{loading ? "Asking…" : "Ask"}</button></div>
        </form>
      </dialog>
    </>
  );
}
