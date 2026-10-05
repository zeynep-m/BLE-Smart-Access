CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE app_users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE access_points (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    location TEXT NOT NULL,
    ble_device_id TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE access_permissions (
    user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    access_point_id UUID NOT NULL REFERENCES access_points(id) ON DELETE CASCADE,
    valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_until TIMESTAMPTZ,
    PRIMARY KEY (user_id, access_point_id),
    CHECK (valid_until IS NULL OR valid_until > valid_from)
);

CREATE TABLE access_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES app_users(id) ON DELETE SET NULL,
    access_point_id UUID NOT NULL REFERENCES access_points(id) ON DELETE RESTRICT,
    event_type TEXT NOT NULL CHECK (event_type IN ('unlock_requested', 'unlock_granted', 'unlock_denied')),
    request_id UUID NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    detail JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX access_events_access_point_time_idx
    ON access_events (access_point_id, occurred_at DESC);
CREATE INDEX access_events_user_time_idx
    ON access_events (user_id, occurred_at DESC);
