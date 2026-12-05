-- SW-T10 door settings from the SW-T4 contract (Door.offlineMode, rssiThreshold, failMode).
-- Defaults match DoorCreate in the contract. fail_mode default follows AD-T2 once decided.
-- Synthetic data only. Review with SW/CE/EEE before applying to shared data.

BEGIN;

ALTER TABLE doors
    ADD COLUMN offline_mode TEXT NOT NULL DEFAULT 'enabled'
        CHECK (offline_mode IN ('enabled', 'disabled')),
    ADD COLUMN rssi_threshold SMALLINT NOT NULL DEFAULT -70
        CHECK (rssi_threshold BETWEEN -100 AND 0),
    ADD COLUMN fail_mode TEXT NOT NULL DEFAULT 'fail_secure'
        CHECK (fail_mode IN ('fail_secure', 'fail_safe'));

-- Review of PR #36: when an admin narrows a permission (later validFrom, earlier validUntil, or a schedule that
-- is not 24/7 any more), credentials issued under the old rules must stop working. The backend revokes them,
-- bumps the door's policy version and sets restricted_at; the door's revocation list (SW-T35) then lists the
-- user until every credential issued before restricted_at has expired.
ALTER TABLE access_grants
    ADD COLUMN restricted_at TIMESTAMPTZ;

COMMIT;
