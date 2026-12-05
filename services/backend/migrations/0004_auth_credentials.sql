-- SW-T11 login and token storage (SW-T6 token spec, SW-T4 contract /auth/*).
-- 1. users.password_hash: scrypt hash written by the backend. NULL = the user cannot log in with a password yet.
-- 2. users.token_version: bumped on disable, role change, password change or "revoke access".
--    Access tokens carry it as the `ver` claim; older tokens are rejected.
-- 3. users.last_login_at: shown as User.lastLoginAt in the API.
-- 4. refresh_tokens: opaque, single-use refresh tokens. Only SHA-256(token) is stored.
--    session_id groups one login; reusing a used token revokes the whole session.
-- Synthetic data only. Review with SW/CE before applying to shared data.

BEGIN;

ALTER TABLE users
    ADD COLUMN password_hash TEXT,
    ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1 CHECK (token_version > 0),
    ADD COLUMN last_login_at TIMESTAMPTZ;

CREATE TABLE refresh_tokens (
    token_hash BYTEA PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    session_id UUID NOT NULL,
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE RESTRICT,
    client TEXT NOT NULL CHECK (client IN ('mobile', 'dashboard')),
    issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    CHECK (expires_at > issued_at)
);

CREATE INDEX refresh_tokens_session_idx ON refresh_tokens (session_id);
CREATE INDEX refresh_tokens_user_idx ON refresh_tokens (user_id);

COMMIT;
