-- SW-T44: let each source produce its newest rows in keyset order before the merged page is joined.
CREATE INDEX IF NOT EXISTS access_events_occurred_id_idx
    ON access_events (occurred_at_device DESC, event_id DESC);

CREATE INDEX IF NOT EXISTS access_decisions_evaluated_id_idx
    ON access_decisions (evaluated_at DESC, decision_id DESC);
