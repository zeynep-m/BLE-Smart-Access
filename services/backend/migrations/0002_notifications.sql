-- SW-T9 notification storage.
-- Notification content is informational and must not contain credentials,
-- signing material, raw BLE payloads, or private audit details.

CREATE TABLE notifications (
    notification_id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE RESTRICT,
    notification_type TEXT NOT NULL CHECK (
        notification_type IN (
            'access_granted',
            'access_denied',
            'device_warning',
            'permission_changed',
            'system'
        )
    ),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
    message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
    door_id UUID REFERENCES doors(door_id) ON DELETE SET NULL,
    access_event_id UUID REFERENCES access_events(event_id) ON DELETE SET NULL,
    read_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX notifications_user_created_idx
    ON notifications (user_id, created_at DESC);

CREATE INDEX notifications_unread_user_created_idx
    ON notifications (user_id, created_at DESC)
    WHERE read_at IS NULL;
