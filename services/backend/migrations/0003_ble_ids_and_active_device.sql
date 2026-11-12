-- SW-T3 follow-up for the SW-T4 API contract.
-- BLE IDs are immutable unsigned 32-bit identifiers carried by credentials.
-- Existing device rows remain as history when a device is replaced.

BEGIN;

CREATE SEQUENCE users_ble_id_seq
    AS BIGINT
    MINVALUE 1
    MAXVALUE 4294967295
    NO CYCLE;

CREATE SEQUENCE doors_ble_id_seq
    AS BIGINT
    MINVALUE 1
    MAXVALUE 4294967295
    NO CYCLE;

ALTER TABLE users
    ADD COLUMN ble_id BIGINT NOT NULL
        DEFAULT nextval('users_ble_id_seq')
        CONSTRAINT users_ble_id_key UNIQUE
        CONSTRAINT users_ble_id_range CHECK (ble_id BETWEEN 1 AND 4294967295);

ALTER TABLE doors
    ADD COLUMN ble_id BIGINT NOT NULL
        DEFAULT nextval('doors_ble_id_seq')
        CONSTRAINT doors_ble_id_key UNIQUE
        CONSTRAINT doors_ble_id_range CHECK (ble_id BETWEEN 1 AND 4294967295);

ALTER SEQUENCE users_ble_id_seq OWNED BY users.ble_id;
ALTER SEQUENCE doors_ble_id_seq OWNED BY doors.ble_id;

CREATE FUNCTION forbid_ble_id_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.ble_id IS DISTINCT FROM OLD.ble_id THEN
        RAISE EXCEPTION 'ble_id is immutable (% %)', TG_TABLE_NAME, OLD.ble_id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER users_ble_id_immutable
    BEFORE UPDATE OF ble_id ON users
    FOR EACH ROW
    EXECUTE FUNCTION forbid_ble_id_change();

CREATE TRIGGER doors_ble_id_immutable
    BEFORE UPDATE OF ble_id ON doors
    FOR EACH ROW
    EXECUTE FUNCTION forbid_ble_id_change();

CREATE UNIQUE INDEX door_devices_one_active_per_door_idx
    ON door_devices (door_id)
    WHERE device_status = 'active';

COMMIT;
