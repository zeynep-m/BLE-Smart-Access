-- SW-T35 offline log ingestion: access_events columns requested by CE
-- (docs/architecture/ce-schema-requests.md, items 1-3; contracts/offline-sync).
-- Additive only: existing rows get the defaults. Needs SW-T3 review.

BEGIN;

ALTER TABLE access_events
    -- Mandatory review of anything approved while the door was offline (ADR-0003).
    ADD COLUMN offline_review_required BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN reviewed_by_user_id UUID REFERENCES users(user_id),
    ADD COLUMN reviewed_at TIMESTAMPTZ,
    -- The door has no clock: how occurred_at_device was obtained.
    ADD COLUMN time_source TEXT NOT NULL DEFAULT 'device_uptime'
        CHECK (time_source IN ('device_uptime', 'server_receipt')),
    ADD COLUMN device_boot_id INTEGER,
    -- Signal strength measured by the door (risk model feature, CE-T12).
    ADD COLUMN rssi_dbm SMALLINT;

-- Dashboard query: events still waiting for review.
CREATE INDEX access_events_review_idx ON access_events (received_at_server DESC)
    WHERE offline_review_required AND reviewed_at IS NULL;

COMMIT;
