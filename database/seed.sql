-- Fictional local development data only. Do not use real people or access logs.

INSERT INTO users (user_id, email, email_normalized, display_name, system_role)
VALUES
    ('00000000-0000-4000-8000-000000000001', 'ayse.demir@example.test', 'ayse.demir@example.test', 'Ayse Demir', 'admin'),
    ('00000000-0000-4000-8000-000000000002', 'mert.kaya@example.test', 'mert.kaya@example.test', 'Mert Kaya', 'member');

INSERT INTO doors (door_id, display_name, location_label)
VALUES
    ('00000000-0000-4000-8000-000000000101', 'Studio entrance', 'Ground floor'),
    ('00000000-0000-4000-8000-000000000102', 'Lab entrance', 'First floor');

INSERT INTO door_devices (device_id, door_id, device_ref, registered_by_user_id, firmware_version)
VALUES
    ('00000000-0000-4000-8000-000000000201', '00000000-0000-4000-8000-000000000101', 'BLE-SA-DEMO-001', '00000000-0000-4000-8000-000000000001', '0.1.0'),
    ('00000000-0000-4000-8000-000000000202', '00000000-0000-4000-8000-000000000102', 'BLE-SA-DEMO-002', '00000000-0000-4000-8000-000000000001', '0.1.0');

INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id)
VALUES
    ('00000000-0000-4000-8000-000000000301', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'owner', now(), '00000000-0000-4000-8000-000000000001'),
    ('00000000-0000-4000-8000-000000000302', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000101', 'member', now(), '00000000-0000-4000-8000-000000000001');
