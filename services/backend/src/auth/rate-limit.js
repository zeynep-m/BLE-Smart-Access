import { ApiError } from "./errors.js";

// Simple in-memory limit on failed logins per email. Enough for one backend process;
// move to the database or Redis if the backend ever runs on several machines.
export function createLoginLimiter({ maxFailures = 5, windowMs = 15 * 60 * 1000, now = () => Date.now() } = {}) {
  const failures = new Map();

  const recent = (key) => (failures.get(key) ?? []).filter((time) => time > now() - windowMs);

  return {
    check(key) {
      const times = recent(key);
      failures.set(key, times);
      if (times.length >= maxFailures) {
        const retryAfter = Math.ceil((times[0] + windowMs - now()) / 1000);
        throw new ApiError(429, "RATE_LIMITED", "Too many failed logins, try again later", {
          headers: { "retry-after": String(Math.max(retryAfter, 1)) },
        });
      }
    },
    fail(key) {
      failures.set(key, [...recent(key), now()]);
    },
    reset(key) {
      failures.delete(key);
    },
  };
}
