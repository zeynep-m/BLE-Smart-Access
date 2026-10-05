-- Synthetic local development data only. Do not use real people or access logs.

INSERT INTO users (user_id, email, email_normalized, display_name, system_role)
VALUES
    ('00000000-0000-4000-8000-000000000001', 'user001@example.test', 'user001@example.test', 'Test User 001', 'admin'),
    ('00000000-0000-4000-8000-000000000002', 'user002@example.test', 'user002@example.test', 'Test User 002', 'member');

INSERT INTO doors (door_id, display_name, location_label)
VALUES
    ('00000000-0000-4000-8000-000000000101', 'test-door-001', 'test-location-001'),
    ('00000000-0000-4000-8000-000000000102', 'test-door-002', 'test-location-002');

INSERT INTO door_devices (device_id, door_id, device_ref, registered_by_user_id, firmware_version)
VALUES
    ('00000000-0000-4000-8000-000000000201', '00000000-0000-4000-8000-000000000101', 'test-device-001', '00000000-0000-4000-8000-000000000001', 'test-fw-0.1.0'),
    ('00000000-0000-4000-8000-000000000202', '00000000-0000-4000-8000-000000000102', 'test-device-002', '00000000-0000-4000-8000-000000000001', 'test-fw-0.1.0');

INSERT INTO access_grants (grant_id, user_id, door_id, access_role, valid_from, granted_by_user_id)
VALUES
    ('00000000-0000-4000-8000-000000000301', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'owner', now(), '00000000-0000-4000-8000-000000000001'),
    ('00000000-0000-4000-8000-000000000302', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000101', 'member', now(), '00000000-0000-4000-8000-000000000001');
