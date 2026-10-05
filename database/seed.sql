INSERT INTO app_users (id, email, display_name) VALUES
    ('00000000-0000-4000-8000-000000000001', 'ayse.demir@example.test', 'Ayse Demir'),
    ('00000000-0000-4000-8000-000000000002', 'mert.kaya@example.test', 'Mert Kaya');

INSERT INTO access_points (id, name, location, ble_device_id) VALUES
    ('00000000-0000-4000-8000-000000000101', 'Studio entrance', 'Ground floor', 'BLE-SA-DEMO-001'),
    ('00000000-0000-4000-8000-000000000102', 'Lab entrance', 'First floor', 'BLE-SA-DEMO-002');

INSERT INTO access_permissions (user_id, access_point_id) VALUES
    ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101'),
    ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000102');
