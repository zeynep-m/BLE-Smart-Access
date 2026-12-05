-- SW-T32: live log stream. PostgreSQL tells the backend (LISTEN access_log_events) when a door event is
-- stored or a risk score is written, so GET /api/v1/access-logs/stream can push it to the dashboard.
-- Review of PR #52: every change is also kept in live_log_changes with an increasing change_id. The stream
-- sends it as the SSE `id:`, and a dashboard that reconnects with that id gets every change it missed, in the
-- order the rows were written. This covers door logs uploaded late (old occurred time) and new risk scores
-- for old logs, which a reload by occurred time misses.
-- The payload carries the change id, kind and row id; the backend loads the row. Notifications are sent on
-- commit. Rows older than the backend's retention (24 h) are deleted by the backend. Needs SW-T3 review.
BEGIN;

CREATE TABLE IF NOT EXISTS live_log_changes (
    change_id  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind       TEXT NOT NULL CHECK (kind IN ('access-log', 'risk-update')),
    -- access_events.event_id (later also access_decisions.decision_id, migration 0011). No foreign key:
    -- a change stays readable for the dashboard's replay even if its row is gone (it is then skipped).
    ref_id     UUID NOT NULL,
    -- clock_timestamp(): when the row was written, not when its transaction began.
    changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS live_log_changes_changed_at_idx ON live_log_changes (changed_at);

-- Records one change and announces it on commit. Used by every live log trigger.
CREATE OR REPLACE FUNCTION record_live_log_change(change_kind TEXT, ref UUID) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    new_id BIGINT;
BEGIN
    INSERT INTO live_log_changes (kind, ref_id) VALUES (change_kind, ref) RETURNING change_id INTO new_id;
    PERFORM pg_notify('access_log_events',
        json_build_object('change_id', new_id::text, 'kind', change_kind, 'event_id', ref)::text);
END;
$$;

CREATE OR REPLACE FUNCTION notify_access_log_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM record_live_log_change(TG_ARGV[0], NEW.event_id);
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS access_events_notify ON access_events;
CREATE TRIGGER access_events_notify AFTER INSERT ON access_events
    FOR EACH ROW EXECUTE FUNCTION notify_access_log_event('access-log');

DROP TRIGGER IF EXISTS risk_scores_notify ON risk_scores;
CREATE TRIGGER risk_scores_notify AFTER INSERT OR UPDATE ON risk_scores
    FOR EACH ROW EXECUTE FUNCTION notify_access_log_event('risk-update');

COMMIT;
