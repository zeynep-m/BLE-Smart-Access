-- SW-T13: credential requests (POST /api/v1/access/credentials, CE-T3 checkAccess()).
-- 1. access_decisions: every policy decision, GRANTED or DENIED (CE schema request, contracts/events), so the
--    risk model and the dashboard also see refused requests. credential_issuances only holds grants.
-- 2. One outstanding credential per user (CE-T3 rule): enforced by the database, so two parallel requests
--    cannot both be granted. The backend marks expired 'issued' rows 'expired' before it asks CE.
-- Needs SW-T3 review.
BEGIN;

CREATE TABLE IF NOT EXISTS access_decisions (
    decision_id   UUID PRIMARY KEY,
    -- Short numeric id for the API (AccessLog id dec-<n>).
    decision_seq  BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    user_id       UUID REFERENCES users(user_id) ON DELETE RESTRICT,
    door_id       UUID REFERENCES doors(door_id) ON DELETE RESTRICT,
    decision      TEXT NOT NULL CHECK (decision IN ('granted', 'denied')),
    reason_code   TEXT NOT NULL CHECK (length(reason_code) BETWEEN 1 AND 64),
    credential_id UUID,
    evaluated_at  TIMESTAMPTZ NOT NULL,
    -- RSSI the phone reported (logging only; the door decides proximity).
    client_rssi   SMALLINT CHECK (client_rssi BETWEEN -127 AND 20),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT access_decisions_granted_has_credential CHECK ((decision = 'granted') = (credential_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS access_decisions_user_time_idx ON access_decisions (user_id, evaluated_at DESC);
CREATE INDEX IF NOT EXISTS access_decisions_door_time_idx ON access_decisions (door_id, evaluated_at DESC);

-- At most one 'issued' credential per user. A second request inside the 60 s window gets a unique violation,
-- which the backend answers with OUTSTANDING_CREDENTIAL.
CREATE UNIQUE INDEX IF NOT EXISTS credential_issuances_one_issued_per_user_idx
    ON credential_issuances (user_id) WHERE credential_status = 'issued';

COMMIT;
