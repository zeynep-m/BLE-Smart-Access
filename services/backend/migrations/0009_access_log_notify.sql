-- SW-T32: live log stream. PostgreSQL tells the backend (LISTEN access_log_events) when a door event is
-- stored or a risk score is written, so GET /api/v1/access-logs/stream can push it to the dashboard.
-- The payload only carries the event id; the backend loads the row. Notifications are sent on commit.
-- Needs SW-T3 review.
BEGIN;

CREATE OR REPLACE FUNCTION notify_access_log_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('access_log_events',
        json_build_object('kind', TG_ARGV[0], 'event_id', NEW.event_id)::text);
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
