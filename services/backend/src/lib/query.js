// Shared query-string and body checks for the admin list endpoints.
import { validationFailed } from "../auth/errors.js";

export const isUuid = (value) =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

export const isTimestamp = (value) =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value) &&
  !Number.isNaN(Date.parse(value));

// Opaque keyset cursor: { t: sort timestamp, i: tie-breaker id }.
export const encodeCursor = (time, id) =>
  Buffer.from(JSON.stringify({ t: new Date(time).toISOString(), i: String(id) })).toString("base64url");

export function decodeCursor(text) {
  try {
    const { t, i } = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    if (typeof t !== "string" || Number.isNaN(Date.parse(t)) || typeof i !== "string" || i.length > 100) return null;
    return { time: t, id: i };
  } catch {
    return null;
  }
}

// Reads a query string with a list of rules and throws one 400 with every problem.
// rules: { name: "uuid" | "boolean" | "timestamp" | "number01" | string[] (enum) }
export function readQuery(searchParams, rules, { maxLimit = 200 } = {}) {
  const details = [];
  const out = {};

  const limitText = searchParams.get("limit");
  out.limit = limitText === null ? 50 : Number(limitText);
  if (!Number.isInteger(out.limit) || out.limit < 1 || out.limit > maxLimit) {
    details.push({ field: "limit", issue: `must be 1 to ${maxLimit}` });
  }
  const cursorText = searchParams.get("cursor");
  out.cursor = cursorText === null ? null : decodeCursor(cursorText);
  if (cursorText !== null && !out.cursor) details.push({ field: "cursor", issue: "is not valid" });

  for (const [name, rule] of Object.entries(rules)) {
    const value = searchParams.get(name);
    if (value === null) {
      out[name] = null;
      continue;
    }
    if (Array.isArray(rule)) {
      if (!rule.includes(value)) details.push({ field: name, issue: `must be one of ${rule.join(", ")}` });
      out[name] = value;
    } else if (rule === "uuid") {
      if (!isUuid(value)) details.push({ field: name, issue: "must be a UUID" });
      out[name] = value;
    } else if (rule === "boolean") {
      if (value !== "true" && value !== "false") details.push({ field: name, issue: "must be true or false" });
      out[name] = value === "true";
    } else if (rule === "timestamp") {
      if (!isTimestamp(value)) details.push({ field: name, issue: "must be an RFC 3339 date-time" });
      out[name] = value;
    } else if (rule === "number01") {
      const number = Number(value);
      if (value.trim() === "" || !(number >= 0 && number <= 1)) details.push({ field: name, issue: "must be 0 to 1" });
      out[name] = number;
    }
  }
  if (details.length) throw validationFailed(details);
  return out;
}

export function rejectUnknown(body, allowed, details) {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) details.push({ field: key, issue: "unknown field" });
  }
}
