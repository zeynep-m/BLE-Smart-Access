-- SW-T10 / issue #115: the result of an offline review (ADR-0003, AD-T1).
-- An offline grant at the door (access_events.offline_review_required) is reviewed by an admin with
-- POST /access-logs/{logId}/review: approved or flagged, with an optional note. reviewed_at and
-- reviewed_by_user_id (migration 0006) record when and by whom.
ALTER TABLE access_events
    ADD COLUMN IF NOT EXISTS review_result TEXT,
    ADD COLUMN IF NOT EXISTS review_note TEXT;

-- Rows reviewed before this migration (no endpoint wrote them, but keep them valid) count as approved.
UPDATE access_events SET review_result = 'approved' WHERE reviewed_at IS NOT NULL AND review_result IS NULL;

ALTER TABLE access_events
    DROP CONSTRAINT IF EXISTS access_events_review_result_check,
    ADD CONSTRAINT access_events_review_result_check CHECK (
        -- A result exists exactly when the row was reviewed, and only rows that need a review get one.
        (review_result IS NULL) = (reviewed_at IS NULL)
        AND (review_result IS NULL OR (review_result IN ('approved', 'flagged') AND offline_review_required))
        AND (review_note IS NULL OR (review_result IS NOT NULL AND char_length(review_note) <= 500))
    );
