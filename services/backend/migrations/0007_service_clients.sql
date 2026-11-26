-- SW-T33: client credentials for CE services (POST /api/v1/auth/service-token, SW-T6).
-- Only a scrypt hash of each secret is stored. Secrets are set with src/auth/set-service-secret.js;
-- a client with no row cannot get a token. Scopes are fixed per client in src/auth/service-clients.js.
CREATE TABLE IF NOT EXISTS service_clients (
  client_id       text PRIMARY KEY
                  CHECK (client_id IN ('ce-risk', 'ce-assistant', 'ce-policy-engine')),
  secret_hash     text NOT NULL,
  -- Bumped when the secret is replaced or the client is disabled; tokens carry it as `ver`,
  -- so tokens issued before stop working at once instead of after their 5 minutes.
  secret_version  integer NOT NULL DEFAULT 1 CHECK (secret_version > 0),
  client_status   text NOT NULL DEFAULT 'active' CHECK (client_status IN ('active', 'disabled')),
  last_token_at   timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
