# Entity relationship diagram

```mermaid
erDiagram
    APP_USERS ||--o{ ACCESS_PERMISSIONS : receives
    ACCESS_POINTS ||--o{ ACCESS_PERMISSIONS : grants
    APP_USERS ||--o{ ACCESS_EVENTS : initiates
    ACCESS_POINTS ||--o{ ACCESS_EVENTS : records

    APP_USERS {
        uuid id PK
        text email UK
        text display_name
        timestamptz created_at
    }
    ACCESS_POINTS {
        uuid id PK
        text name
        text location
        text ble_device_id UK
        timestamptz created_at
    }
    ACCESS_PERMISSIONS {
        uuid user_id PK, FK
        uuid access_point_id PK, FK
        timestamptz valid_from
        timestamptz valid_until
    }
    ACCESS_EVENTS {
        uuid id PK
        uuid user_id FK
        uuid access_point_id FK
        text event_type
        uuid request_id
        timestamptz occurred_at
        jsonb detail
    }
```

`access_events` is an operational audit record. Seed data is fictional and does not represent personal access logs.
