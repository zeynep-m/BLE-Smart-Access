# Initial data model draft

Status: draft for SW-T3 review. AD-T4 prototype data handling is recorded below.

Review the initial schema with Software Engineering, Computer Engineering, and Electrical and Electronics Engineering before applying it to shared data. The draft is at [services/backend/migrations/0001_initial_schema.sql](../../services/backend/migrations/0001_initial_schema.sql).

## Entity relationship diagram

```mermaid
erDiagram
	USERS ||--o{ ACCESS_GRANTS : receives
	DOORS ||--o{ ACCESS_GRANTS : controls
	USERS o|--o{ DOOR_DEVICES : provisions
	DOORS ||--o{ DOOR_DEVICES : contains
	USERS ||--o{ CREDENTIAL_ISSUANCES : requests
	DOORS ||--o{ CREDENTIAL_ISSUANCES : scopes
	DOOR_DEVICES ||--o{ CREDENTIAL_ISSUANCES : challenges
	USERS o|--o{ ACCESS_EVENTS : attempts
	DOORS ||--o{ ACCESS_EVENTS : records
	DOOR_DEVICES ||--o{ ACCESS_EVENTS : reports
	USERS o|--o{ ADMIN_AUDIT_EVENTS : performs
	USERS ||--o{ NOTIFICATIONS : receives
	DOORS o|--o{ NOTIFICATIONS : references
	ACCESS_EVENTS o|--o{ NOTIFICATIONS : references
```

`USERS` to `DOOR_DEVICES` represents the administrator who registered/provisioned the device. A device can exist without a current user association. The access-event actor can be null for unknown or invalid credentials.

`access_events.credential_ref` is an opaque identifier and intentionally has no foreign key. An event may refer to an online ticket or an offline authorization record that has not been synchronized to the server.

## Tables and purpose

| Table | Purpose | Important constraints |
| --- | --- | --- |
| `users` | Accounts for app users and administrators | Unique normalized email; disabled accounts cannot receive new access |
| `doors` | Logical access points | Keep location labels as specific as operationally necessary |
| `door_devices` | ESP32-C3 device registration and sync state | Store key identifiers and versions only, never key material |
| `access_grants` | User-to-door permissions and validity windows | CE policy contract defines role and schedule semantics |
| `credential_issuances` | Metadata for short-lived, door/challenge-bound tickets | Never store raw ticket or signing secret; expire/revoke state updated transactionally |
| `access_events` | Allow/deny outcomes from the door | Idempotent event ID, opaque credential reference, and per-device sequence for offline sync |
| `admin_audit_events` | Administrative changes such as grant creation/revocation | Log only whitelisted change details; avoid copying full user records |
| `notifications` | Recipient-scoped informational messages | Read state is represented by nullable `read_at`; never store credentials or raw BLE payloads |

## Draft design rules

- `users.system_role` is for application administration (for example, `member` or `admin`). `access_grants.access_role` is the door-specific permission context. The accepted role names and schedule format belong in the CE policy contract.
- `credential_issuances` stores the ticket ID, challenge digest, door/device binding, issue/expiry time, status, policy version, and signing-key identifier. It does **not** store the ticket, HMAC secret, or private signing key.
- To enforce one outstanding ticket per user, the policy service should mark expired tickets before issuing another and perform the issue operation in a transaction. The partial unique index in the migration is a second guard; it is not a substitute for expiry processing.
- `access_events.occurred_at_device` is the device-reported time. `received_at_server` is set by the API at ingestion. Keep both so clock drift and offline delay are visible.
- `access_events.credential_ref` may identify an online issuance or an offline authorization. It is a reference only; never store the ticket itself in the event log.
- The device sequence plus event ID lets the API deduplicate retries. Device-local queue limits and retention are hardware/offline-contract decisions.
- The API service is the only service that reads/writes PostgreSQL directly. The CE policy service receives the minimum request context it needs through an internal API.
- Do not add a production retention scheduler or production location detail until the relevant team and advisor review it.

## Decisions needed before approval

1. CE: accepted access-role names, schedule representation, and policy versioning.
2. CE + EEE: HMAC vs. digital signature, ticket/key identifiers, key provisioning/rotation, and device revocation behavior.
3. SW + CE + EEE: source of time, maximum offline authorization age, and how device queue sequence numbers reset or roll over.
4. SW: whether email is the account identifier and whether multiple device records can attach to one logical door.

## AD-T4 prototype data handling

- Use synthetic users, credentials, and access events only. Do not use real names or real door-access records.
- Keep event-level test logs for up to 30 days, then delete them. Aggregate counts may be kept for analysis only if needed and must not reconstruct individual access histories.
- Delete synthetic test accounts, credentials, and local/offline copies when testing ends or the project wraps up.
- Committed fixtures are visible to repository contributors. Local database data is visible only to authorized project teammates on their development machines.
- The bounded [synthetic-data cleanup script](../../scripts/cleanup-synthetic-data.sql) removes only the committed fixture UUIDs. For a disposable local database, follow it with `docker compose down -v`.
- The [old-event purge script](../../scripts/purge-old-synthetic-events.sql) separately removes synthetic event-level logs older than 30 days. It uses `access_events.received_at_server` as the cutoff timestamp so a device clock cannot extend retention. It also purges `admin_audit_events` when those rows are treated as event-level test logs.
- The designated SW-T3 database maintainer or backend owner runs the old-event purge daily in the local prototype. If the rule must be a strict 30-day maximum, run it close to the expiry time.
- The 30-day period is a practical prototype suggestion, not a period required by KVKK. KVKK guidance ties storage to applicable legal requirements or the purpose for processing, then calls for erasure, destruction, or anonymization when data is no longer needed. A real deployment should be reviewed with the relevant advisor or data controller.

UUID values are generated by the application. The schema requires no PostgreSQL extension and contains no key material.