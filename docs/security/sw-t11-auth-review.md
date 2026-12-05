# Security review: login and JWT auth (SW-T11, PR #32)

Scope: `services/backend/src/auth/`, migration `0004_auth_credentials.sql`, the notification routes in `server.js`.
Spec: SW-T6 token spec, SW-T4 contract `/auth/*`. Reviewed points are the ones requested in the PR #32 review.

Every point below has an automated test. CI (`.github/workflows/backend.yml`) runs all of them on every PR that
touches `services/backend/`, against PostgreSQL 16 with every migration applied.

## Results

| # | Review point | How it is enforced | Tests | Result |
|---|---|---|---|---|
| 1 | RS256 claims and expiration | Only `alg: RS256` (blocks `none` and HS256-with-public-key); `typ` must be `JWT`; `iss = bleaccess-backend`, `aud = bleaccess-api`; `exp` and `iat` required integers; `exp`/`nbf`/`iat` checked with 30 s leeway; user tokens must carry `sub`, `sid` (UUIDs), `ver` (> 0), `role`, `client`, `jti`; `role` must match the user's current role | `security.test.js` "RS256 claims and expiry"; `auth.test.js` "alg none", "expired token", "tampered" | Pass, hardened (see findings 2, 3) |
| 2 | JWKS behaviour | `/.well-known/jwks.json` lists only `kty, kid, use, alg, n, e`; token header `kid` selects the key; unknown `kid` is rejected; previous public keys can stay listed during rotation (`JWT_PREVIOUS_PUBLIC_KEY_FILES`) | "JWKS and key rotation"; `auth.test.js` "JWKS lists the public key" | Pass, rotation added (finding 4) |
| 3 | Refresh rotation and reuse detection | Opaque 32-byte token, only SHA-256 stored; single use; reuse revokes the whole session; once a session has a revoked token, no token of that session works | "refresh rotation, reuse detection and token_version"; `pg-store.test.js` incl. 5 parallel refreshes on PostgreSQL | Pass after fix (finding 1) |
| 4 | Token-version invalidation | `ver` claim must equal `users.token_version`; disable, role change and "revoke access" bump it (SW-T10 users service also revokes refresh tokens in the same transaction) | "token_version bump kills access tokens"; `auth.test.js` "bumping token_version"; `pg-store.test.js` | Pass |
| 5 | Persistent production key | `NODE_ENV=production` refuses to start without `JWT_PRIVATE_KEY_FILE` and `JWT_KID`; key must be RSA >= 2048 bits; same file = tokens survive restarts | "production key configuration" | Pass, stricter (finding 5) |
| 6 | Migration compatibility | 0004 only adds nullable/defaulted columns and a new table; existing users get `token_version = 1`, `password_hash = NULL` (cannot log in until a password is set) | `migrations.test.js` (empty DB, every file in order, legacy user before 0004); CI "Apply migrations" step | Pass |
| 7 | One token model for notifications and internal services | Notifications call `authService.authenticate` (no `jsonwebtoken`, no `JWT_SECRET` left in `src/`). Future service tokens: see below | grep in review; notification tests | Pass for notifications; services: see open points |

## Findings fixed in this review

1. **Parallel refresh race (medium).** Two requests with the same refresh token: the loser revoked the session, but the
   winner could insert its new token after that revocation, so the new token stayed usable. Fix: a session with any
   revoked token is treated as revoked (`session_revoked` in `findRefreshToken`). Test: 5 parallel refreshes on PostgreSQL.
2. **Missing-claim tokens (low).** A token signed by our key without `ver` passed the version check (`undefined < 1` is
   false). Only our own key can sign, but a future service token would have been accepted as a user token. Fix: strict
   user-claim shape check (`hasUserClaims`).
3. **Role claim not compared (low).** Fix: `role` must match the user's current role.
4. **No key rotation path (low).** Fix: `JWT_PREVIOUS_PUBLIC_KEY_FILES="kid=path,..."` keeps old public keys in JWKS.
5. **Production config (low).** `JWT_KID` is now required in production; weak or non-RSA keys are refused.

## Internal-service authentication (point 7)

- User-facing routes (auth, users, doors, permissions, access logs, notifications) all use one model: the RS256 access
  token from `/auth/login`, checked by `authService.authenticate`.
- Services calling the backend (planned `POST /auth/service-token`, SW-T6 section 4) will get RS256 tokens from the same
  keys and the same JWKS, with their own `aud`; `keys.verify(token, { audience })` already supports this, and
  `hasUserClaims` keeps those tokens from being accepted as user tokens.
- Backend calling the CE security service (PR #38) uses `X-Internal-Token`, because that is what the CE contract
  (`contracts/api/ce-security-internal.md`) defines. Moving CE to our RS256 service tokens is a cross-team decision for CE
  (Umut); it is listed as an open point, not changed here.

## Residual risks (accepted for the prototype)

- Access tokens stay valid until `exp` (15 min) after logout; disable/role change/revoke access cut them at once via `ver`.
- The login rate limiter is in memory, per process; a multi-instance deployment needs a shared store.
- The refresh cookie is `Secure`, so the dashboard needs HTTPS (or localhost) to keep it.
- Dashboard login and refresh put the refresh token only in the HttpOnly cookie, not in JSON. Mobile token
  responses still contain the refresh token; HttpOnly does not stop XSS from making authenticated requests.
- `POST /auth/service-token` (SW-T33, PR #49): failed secrets are limited per client and source address, in memory, per process.
