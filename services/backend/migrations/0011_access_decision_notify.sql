-- SW-T13 follow-up: credential decisions (access_decisions, migration 0010) appear in the access logs as
-- `source: issuance`, so the live log stream (SW-T32) is told about them like door events.
-- Same change log, channel and payload as migration 0009; event_id carries the decision_id. Sent on commit.
-- Needs SW-T3 review.
BEGIN;

CREATE OR REPLACE FUNCTION notify_access_decision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM record_live_log_change('access-log', NEW.decision_id);
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS access_decisions_notify ON access_decisions;
CREATE TRIGGER access_decisions_notify AFTER INSERT ON access_decisions
    FOR EACH ROW EXECUTE FUNCTION notify_access_decision();

COMMIT;
