# Entity relationship diagram

```mermaid
erDiagram
    USERS ||--o{ DOOR_DEVICES : registers
    USERS ||--o{ ACCESS_GRANTS : receives
    DOORS ||--o{ DOOR_DEVICES : contains
    DOORS ||--o{ ACCESS_GRANTS : controls
    USERS ||--o{ CREDENTIAL_ISSUANCES : receives
    DOORS ||--o{ CREDENTIAL_ISSUANCES : authorizes
    DOOR_DEVICES ||--o{ CREDENTIAL_ISSUANCES : serves
    USERS ||--o{ ACCESS_EVENTS : initiates
    DOORS ||--o{ ACCESS_EVENTS : records
    DOOR_DEVICES ||--o{ ACCESS_EVENTS : produces
    USERS ||--o{ ADMIN_AUDIT_EVENTS : performs

    USERS {
        uuid user_id PK
        text email
        text email_normalized UK
        text display_name
        text system_role
        text account_status
        timestamptz created_at
        timestamptz updated_at
    }
    DOORS {
        uuid door_id PK
        text display_name
        text location_label
        text door_status
        timestamptz created_at
        timestamptz updated_at
    }
    DOOR_DEVICES {
        uuid device_id PK
        uuid door_id FK
        text device_ref UK
        text device_status
        text firmware_version
        bigint policy_version
    }
    ACCESS_GRANTS {
        uuid grant_id PK
        uuid user_id FK
        uuid door_id FK
        text access_role
        text grant_status
        timestamptz valid_from
        timestamptz valid_until
    }
    CREDENTIAL_ISSUANCES {
        uuid credential_id PK
        uuid user_id FK
        uuid door_id FK
        uuid device_id FK
        bytea challenge_digest
        timestamptz expires_at
        text credential_status
    }
    ACCESS_EVENTS {
        uuid event_id PK
        uuid door_id FK
        uuid device_id FK
        bigint device_sequence
        uuid user_id FK
        text decision
        text reason_code
        timestamptz occurred_at_device
    }
    ADMIN_AUDIT_EVENTS {
        uuid audit_event_id PK
        uuid actor_user_id FK
        text action_code
        text entity_type
        uuid entity_id
        jsonb change_details
    }
```

`access_events` is a device-originated operational record. `admin_audit_events` records administrative changes. Seed data is fictional and does not represent personal access logs.
