import { validationFailed } from "../auth/errors.js";
import { isTimestamp } from "../lib/query.js";

export const ROLES = ["admin", "user"];
export const STATUSES = ["active", "disabled"];
export const isUuid = (value) =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function checkUnknown(body, allowed, details) {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) details.push({ field: key, issue: "unknown field" });
  }
}

function checkFullName(value, details) {
  if (typeof value !== "string" || value.trim().length < 1 || value.trim().length > 120) {
    details.push({ field: "fullName", issue: "must be 1 to 120 characters" });
  }
}

// UserCreate (SW-T4): email, fullName, role, initialPassword
export function validateUserCreate(body) {
  const details = [];
  checkUnknown(body, ["email", "fullName", "role", "initialPassword"], details);
  if (typeof body.email !== "string" || body.email.length > 254 || !EMAIL.test(body.email.trim())) {
    details.push({ field: "email", issue: "must be a valid email address" });
  }
  checkFullName(body.fullName, details);
  if (!ROLES.includes(body.role)) details.push({ field: "role", issue: "must be admin or user" });
  if (typeof body.initialPassword !== "string" || body.initialPassword.length < 8 || body.initialPassword.length > 128) {
    details.push({ field: "initialPassword", issue: "must be 8 to 128 characters" });
  }
  if (details.length) throw validationFailed(details);
  return {
    email: body.email.trim(),
    fullName: body.fullName.trim(),
    role: body.role,
    initialPassword: body.initialPassword,
  };
}

// UserUpdate (SW-T4): at least one of fullName, role, status, resetPhoneBinding
export function validateUserUpdate(body) {
  const details = [];
  checkUnknown(body, ["fullName", "role", "status", "resetPhoneBinding"], details);
  if (Object.keys(body).length === 0) details.push({ field: "body", issue: "must contain at least one field" });
  if ("fullName" in body) checkFullName(body.fullName, details);
  if ("role" in body && !ROLES.includes(body.role)) details.push({ field: "role", issue: "must be admin or user" });
  if ("status" in body && !STATUSES.includes(body.status)) {
    details.push({ field: "status", issue: "must be active or disabled" });
  }
  if ("resetPhoneBinding" in body && typeof body.resetPhoneBinding !== "boolean") {
    details.push({ field: "resetPhoneBinding", issue: "must be true or false" });
  }
  if (details.length) throw validationFailed(details);
  const changes = {};
  if ("fullName" in body) changes.fullName = body.fullName.trim();
  if ("role" in body) changes.role = body.role;
  if ("status" in body) changes.status = body.status;
  return changes;
}

// GET /users query: limit (1-200, default 50), cursor, q, role, status
export function validateUserQuery(searchParams) {
  const details = [];
  const limitText = searchParams.get("limit");
  const limit = limitText === null ? 50 : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) details.push({ field: "limit", issue: "must be 1 to 200" });
  const role = searchParams.get("role");
  if (role !== null && !ROLES.includes(role)) details.push({ field: "role", issue: "must be admin or user" });
  const status = searchParams.get("status");
  if (status !== null && !STATUSES.includes(status)) details.push({ field: "status", issue: "must be active or disabled" });
  const cursorText = searchParams.get("cursor");
  let cursor = null;
  if (cursorText !== null) {
    cursor = decodeCursor(cursorText);
    if (!cursor) details.push({ field: "cursor", issue: "is not valid" });
  }
  const q = searchParams.get("q")?.trim() || null;
  if (q && q.length > 254) details.push({ field: "q", issue: "is too long" });
  if (details.length) throw validationFailed(details);
  return { limit, cursor, q, role, status };
}

// Keyset cursor: newest first by (createdAt, id).
export const encodeCursor = (user) =>
  Buffer.from(JSON.stringify({ c: user.cursorCreatedAt ?? new Date(user.createdAt).toISOString(), i: user.id })).toString("base64url");

export function decodeCursor(text) {
  try {
    const { c, i } = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    if (!isTimestamp(c) || !isUuid(i)) return null;
    return { createdAt: c, id: i };
  } catch {
    return null;
  }
}
