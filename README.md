# BLE Smart Access

Shared Capstone I repository for the BLE-based smart access system. The project combines an iOS mobile app, an administrator dashboard, a Node.js/PostgreSQL backend, Computer Engineering security and analytics services, and an ESP32-C3 door device.

## Repository map

```text
apps/
  mobile/                 React Native iOS client
  admin-dashboard/        Browser-based administration UI
services/
  backend/                 Node.js API and PostgreSQL integration
  security/                Credential checks, policy, revocation, offline rules
  analytics-assistant/     Isolation Forest scoring and restricted query assistant
firmware/
  esp32-c3/                BLE device and lock-control firmware
contracts/
  api/                     HTTP API and JSON schemas
  ble/                     BLE roles, payloads, and challenge-response flow
  credentials/             Credential fields, lifetime, signing, and revocation
  offline-sync/            Offline authorization and event synchronization
  events/                  Access-log event schema
docs/
  architecture/            System diagrams and component boundaries
  decisions/               Architecture Decision Records (ADRs)
hardware/
  schematics/              Circuit diagrams and wiring notes
  components/              BOM, datasheets, and selection notes
  enclosure/               Mounting and environmental design
tests/
  integration/             Cross-component tests and fixtures
scripts/                   Shared developer and verification scripts
```

Each component directory has a short README describing its responsibility and local development entry point. Put the canonical interface definition in `contracts/`; do not keep competing copies of a payload or schema in each team folder.

## Who works where

- **Software Engineering:** `apps/` and `services/backend/`
- **Computer Engineering:** `services/security/` and `services/analytics-assistant/`
- **Electrical and Electronics Engineering:** `firmware/esp32-c3/` and `hardware/`
- **All departments:** `contracts/`, `docs/architecture/`, `tests/integration/`

Record the responsible contributor and reviewers in team planning or the GitHub issue.

## Shared project rules

1. Agree on a contract in `contracts/` before one team implements against it. Record cross-team decisions in `docs/decisions/` and link the decision from the contract.
2. Use stable task IDs from the WBS in issue titles and branch names where practical, for example `SW-T21` or `CE-T4`.
3. Keep secrets, private keys, live access logs, and real user data out of Git. Use synthetic fixtures under test directories.
4. A BLE identifier is for discovery and matching, not proof of authorization. See the [BLE contract](contracts/ble/ble-contract.md) and [credential contract](contracts/credentials/README.md) for identity, challenge handling, credential signing, and replay protection.
5. Changes to authentication, authorization, offline access, lock behavior, or access-log fields need review from the affected departments.
6. Keep each component's build, test, and run commands up to date in its README.

## Getting started

Use the component READMEs for setup and test commands: [mobile app](apps/mobile/README.md), [admin dashboard](apps/admin-dashboard/README.md), [backend](services/backend/README.md), [security service](services/security/README.md), [analytics assistant](services/analytics-assistant/README.md), and [ESP32-C3 firmware](firmware/esp32-c3/README.md). For backend development, start with the [local database setup](#local-database) below.

### Contributing

1. Clone the repository and create a branch for one WBS task.
2. Read `CONTRIBUTING.md` and the relevant contract README.
3. Open or link a GitHub issue with the WBS task ID, owner, acceptance criteria, and dependencies.
4. Make the change in the owning component. Update shared contracts in the same PR when behavior or payloads change.
5. Open a pull request and request review from the affected department(s).

## Local database

Requirements: Docker or Docker Desktop with Compose.

```sh
cp .env.example .env
docker compose up -d db
```

On an empty volume, the root Compose file starts PostgreSQL, applies every migration in [services/backend/migrations](services/backend/migrations) in number order, and then loads the synthetic [database/seed.sql](database/seed.sql). A pull request that adds a migration must also mount it in `docker-compose.yml` before the seed; `services/backend/src/compose-init.test.js` fails otherwise. PostgreSQL runs these files only when the volume is created, so after pulling a new migration, reset the local database with the commands below. The canonical ERD and data-handling policy are in [docs/architecture/data-model.md](docs/architecture/data-model.md). The `.env.example` values are for throwaway local development only. Never commit `.env` or use these values for shared or deployed databases.

To reset only this disposable local database and reapply the migration and seed data:

```sh
docker compose down -v
docker compose up -d db
```

`docker compose down -v` removes only this Compose project's local PostgreSQL container, network, and volume. It does not remove mobile-app caches, firmware/offline device queues, or any other local copies. Do not run the reset command against a shared database or a volume containing data you need.

## Data handling and retention

SW-T3 uses synthetic users, credentials, and access events only. Do not add real names, real door-access records, raw credentials, signing secrets, private keys, or live access data.

- **Kept:** synthetic schema fixtures and event-level test logs, only to verify access flows and offline synchronization.
- **Who can see it:** repository contributors can see committed synthetic fixtures; local database access is limited to authorized project teammates on their development machines.
- **Retention:** event-level test logs are kept for up to 30 days, then deleted. Aggregate counts may be kept for analysis only when needed and must not reconstruct individual access histories.
- **30-day event cleanup:** the designated SW-T3 database maintainer or backend owner runs the bounded [scripts/purge-old-synthetic-events.sql](scripts/purge-old-synthetic-events.sql) daily against the disposable local database. It uses the server receipt timestamp for the cutoff and keeps recent synthetic rows. If the rule must be a strict 30-day maximum, run it close to the expiry time.
- **End of testing:** run [scripts/cleanup-synthetic-data.sql](scripts/cleanup-synthetic-data.sql) to delete the committed synthetic database fixtures, then run `docker compose down -v` to remove only the local PostgreSQL volume. Do not use either script against shared or production data.
- **Mobile and firmware cleanup:** the mobile app stores session tokens locally, and the firmware stores access records in flash. Handle those copies separately at the end of testing; resetting the Compose database does not clear either device.

The 30-day period is a practical prototype suggestion, not a period required by KVKK. KVKK guidance ties storage to applicable legal requirements or the purpose for processing, then calls for erasure, destruction, or anonymization when data is no longer needed. A real deployment must be reviewed with the relevant advisor or data controller.

Daily purge command, run from the repository root while Compose is running:

```sh
docker compose exec -T db psql -U ble_app -d ble_smart_access -v ON_ERROR_STOP=1 \
  < scripts/purge-old-synthetic-events.sql
```

Change the database name and user if `.env` uses different values.

## Current status

The core components are implemented as a capstone prototype. The iOS app supports sign-in, BLE door discovery, and access history. The dashboard supports managing users, doors, and permissions and reviewing access records. The Node.js backend owns PostgreSQL persistence and coordinates with the security service, which evaluates access policy and issues short-lived credentials. The analytics assistant provides advisory risk scores and read-only queries; it does not authorize access.

The phone needs backend connectivity to obtain a credential. The ESP32-C3 verifies it locally over BLE, logs the decision, and can pulse the relay. Mobile unlock is disabled by default and has had limited tabletop testing. The backend implements door log upload and revocation endpoints, but firmware Wi-Fi sync is not implemented. The normal firmware build refuses unlocks before a successful revocation sync; unsynced unlocks are for bench testing only.

This is not ready for an installed door. Firmware Wi-Fi sync, RSSI calibration, and secure key provisioning remain open. See the [firmware status](firmware/esp32-c3/README.md#status) and the [cross-component test suite](tests/integration/ce_access_flow/README.md) for current coverage and limitations.
