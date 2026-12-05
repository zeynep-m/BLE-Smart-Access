-- Review of PR #61: credential decisions (`dec-<n>`, access_decisions, migration 0010) are in GET /access-logs,
-- so the CE risk job scores them too. A risk score now belongs to exactly one door event OR one decision.
-- Same upsert rule as 0008: the same (logId, modelVersion) replaces the earlier score.
-- Additive: existing rows keep their event_id. Needs SW-T3 review.
BEGIN;

ALTER TABLE risk_scores
    ALTER COLUMN event_id DROP NOT NULL,
    ADD COLUMN decision_id UUID REFERENCES access_decisions(decision_id) ON DELETE CASCADE,
    ADD CONSTRAINT risk_scores_one_target CHECK (num_nonnulls(event_id, decision_id) = 1),
    ADD CONSTRAINT risk_scores_decision_model_key UNIQUE (decision_id, model_version);

-- Latest score of a decision (access logs riskScore).
CREATE INDEX IF NOT EXISTS risk_scores_decision_latest_idx ON risk_scores (decision_id, scored_at DESC)
    WHERE decision_id IS NOT NULL;

-- Live stream (0009): a decision's score is announced with the decision_id, like its access-log event (0011).
CREATE OR REPLACE FUNCTION notify_risk_score() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('access_log_events',
        json_build_object('kind', 'risk-update', 'event_id', coalesce(NEW.event_id, NEW.decision_id))::text);
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS risk_scores_notify ON risk_scores;
CREATE TRIGGER risk_scores_notify AFTER INSERT OR UPDATE ON risk_scores
    FOR EACH ROW EXECUTE FUNCTION notify_risk_score();

COMMIT;
