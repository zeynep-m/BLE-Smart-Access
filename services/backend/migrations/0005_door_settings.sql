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

COMMIT;
