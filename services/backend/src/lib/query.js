// Shared query-string and body checks for the admin list endpoints.
import { validationFailed } from "../auth/errors.js";

export const isUuid = (value) =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

// RFC 3339 date-time that PostgreSQL accepts as timestamptz. Date.parse alone is not enough: it takes
// 2026-02-30 or 24:00, which PostgreSQL rejects with a database error (review of PR #50).
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;
export function isTimestamp(value) {
  const m = typeof value === "string" ? TIMESTAMP.exec(value) : null;
  if (!m) return false;
  const [year, month, day, hour, minute, second = 0, , offHour = 0, offMinute = 0] =
    [m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9]].map((part, i) => (i === 6 || part === undefined ? part : Number(part)));
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth && hour <= 23 && minute <= 59 &&
    second <= 59 && offHour <= 15 && offMinute <= 59;
}

// Credential decision log id `dec-<decision_seq>` -> the seq as text, or null. The seq is a PostgreSQL bigint,
// so anything past 9223372036854775807 (or with leading zeros, which would alias another id) is not an id;
// passing it to the query would fail with a database error (review of PR #50).
const MAX_BIGINT = 9223372036854775807n;
export function decisionSeqOf(logId) {
  const m = typeof logId === "string" ? /^dec-([1-9][0-9]{0,18})$/.exec(logId) : null;
  return m && BigInt(m[1]) <= MAX_BIGINT ? m[1] : null;
}

// Opaque keyset cursor: { t: sort timestamp, i: tie-breaker id }.
// PostgreSQL keeps microseconds but a JavaScript Date only milliseconds, so the cursor carries the sort time as
// text made by PostgreSQL itself (select cursorTime(column) AS cursor_time and pass row.cursor_time). Rounding
// it to milliseconds would skip rows of the same millisecond between pages (review of PR #36).
export const cursorTime = (column) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export const encodeCursor = (time, id) => {
  if (typeof time !== "string") throw new TypeError("encodeCursor needs the cursor_time text from PostgreSQL");
  return Buffer.from(JSON.stringify({ t: time, i: String(id) })).toString("base64url");
};

export function decodeCursor(text) {
  try {
    const { t, i } = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    // Every list keyed this way uses a UUID tie-breaker; anything else would fail in the ::uuid cast.
    if (!isTimestamp(t) || !isUuid(i)) return null;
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
