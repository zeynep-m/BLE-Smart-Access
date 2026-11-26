-- SW-T33: risk scores from the CE risk service (POST /api/v1/risk/scores, contract in SW-T4 / PR #45).
-- Separate table (not columns on access_events) so an event can be rescored by a new model version.
-- Advisory only: nothing here affects credential issuance. Needs SW-T3 review.
BEGIN;

CREATE TABLE IF NOT EXISTS risk_scores (
    risk_score_id    UUID PRIMARY KEY,
    event_id         UUID NOT NULL REFERENCES access_events(event_id) ON DELETE CASCADE,
    -- The API log id the CE service sent (door-<bleId>-<seq>), kept for tracing.
    log_id           TEXT NOT NULL,
    model_version    TEXT NOT NULL CHECK (length(model_version) BETWEEN 1 AND 100),
    -- Calibrated at training time, sent with up to three decimals (RiskScore.score).
    score            NUMERIC(4, 3) NOT NULL CHECK (score >= 0 AND score <= 1),
    label            TEXT NOT NULL CHECK (label IN ('normal', 'suspicious', 'anomalous')),
    top_factors      JSONB NOT NULL DEFAULT '[]'::jsonb
                     CHECK (jsonb_typeof(top_factors) = 'array' AND jsonb_array_length(top_factors) <= 3),
    scored_at        TIMESTAMPTZ NOT NULL,
    -- Which service client wrote it (service_clients.client_id, migration 0007).
    scored_by_client TEXT NOT NULL,
    received_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Upsert key from the contract: the same (logId, modelVersion) replaces the earlier score.
    CONSTRAINT risk_scores_event_model_key UNIQUE (event_id, model_version)
);

-- GET /risk/scores: highest first.
CREATE INDEX IF NOT EXISTS risk_scores_score_idx ON risk_scores (score DESC, risk_score_id DESC);
-- Latest score of an event (access logs riskScore).
CREATE INDEX IF NOT EXISTS risk_scores_event_latest_idx ON risk_scores (event_id, scored_at DESC);

COMMIT;
