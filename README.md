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
  github-setup.md          Repository issues, branches, and PR settings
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

The `Responsible`/reviewer for each component should be recorded in team planning or the GitHub issue. This starter does not assign individual approval rights.

## Shared project rules

1. Agree on a contract in `contracts/` before one team implements against it. Record cross-team decisions in `docs/decisions/` and link the decision from the contract.
2. Use stable task IDs from the WBS in issue titles and branch names where practical, for example `SW-T21` or `CE-T4`.
3. Keep secrets, private keys, live access logs, and real user data out of Git. Use synthetic fixtures under test directories.
4. A BLE identifier must not be treated as proof of authorization. The final BLE contract must explain the rotating challenge, nonce, timestamp, HMAC input, replay handling, and whether any identifier can reveal a stable user/device identity.
5. Changes to authentication, authorization, offline access, lock behavior, or access-log fields need review from the affected departments.
6. Document the exact command to build, test, and run each component in its local README once its toolchain is selected.

## Getting started

This is a structure-first repository. Before adding framework scaffolding, each team should confirm the toolchain and write its setup/test commands in the component README.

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

The database is available at `localhost:5432` with the local development defaults in `.env`. The schema is a draft for SW-T3 review; do not apply it to shared data until SW, CE, and EEE review it. The database volume is disposable:

```sh
docker compose down -v
```

The migration is [services/backend/migrations/0001_initial_schema.sql](services/backend/migrations/0001_initial_schema.sql); the ER diagram and fictional seed data are in [database](database). Do not put real passwords, tokens, signing keys, or personal access logs in Git; use untracked `.env` files for local overrides.

## Current status

The repository contains the agreed starting layout, interface-documentation stubs, and an initial SW-T3 database migration draft. It does not yet define final BLE bytes, API routes, or production cryptographic key handling. Those decisions belong in the contracts and ADRs before implementation.

The current database draft is documented in [docs/architecture/data-model.md](docs/architecture/data-model.md) and [services/backend/migrations/0001_initial_schema.sql](services/backend/migrations/0001_initial_schema.sql). Review it with SW, CE, and EEE before applying it to shared data.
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
  github-setup.md          Repository issues, branches, and PR settings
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

The `Responsible`/reviewer for each component should be recorded in team planning or the GitHub issue. This starter does not assign individual approval rights.

## Shared project rules

1. Agree on a contract in `contracts/` before one team implements against it. Record cross-team decisions in `docs/decisions/` and link the decision from the contract.
2. Use stable task IDs from the WBS in issue titles and branch names where practical, for example `SW-T21` or `CE-T4`.
3. Keep secrets, private keys, live access logs, and real user data out of Git. Use synthetic fixtures under test directories.
4. A BLE identifier must not be treated as proof of authorization. The final BLE contract must explain the rotating challenge, nonce, timestamp, HMAC input, replay handling, and whether any identifier can reveal a stable user/device identity.
5. Changes to authentication, authorization, offline access, lock behavior, or access-log fields need review from the affected departments.
6. Document the exact command to build, test, and run each component in its local README once its toolchain is selected.

## Getting started

This is a structure-first repository. Before adding framework scaffolding, each team should confirm the toolchain and write its setup/test commands in the component README.

1. Clone the repository and create a branch for one WBS task.
2. Read [CONTRIBUTING.md](CONTRIBUTING.md) and the relevant contract README.
3. Open or link a GitHub issue with the WBS task ID, owner, acceptance criteria, and dependencies.
4. Make the change in the owning component. Update shared contracts in the same PR when behavior or payloads change.
5. Open a pull request and request review from the affected department(s).

## Local database

Requirements: Docker or Docker Desktop with Compose.

```sh
cp .env.example .env
docker compose up -d db
```

The database is available at `localhost:5432` with the local development defaults in `.env`. The schema is a draft for SW-T3 review; do not apply it to shared data until SW, CE, and EEE review it. The database volume is disposable:

```sh
docker compose down -v
```

The migration is [services/backend/migrations/0001_initial_schema.sql](services/backend/migrations/0001_initial_schema.sql); the ER diagram and fictional seed data are in [database](database). Do not put real passwords, tokens, signing keys, or personal access logs in Git; use untracked `.env` files for local overrides.

## Current status

The repository contains the agreed starting layout, interface-documentation stubs, and an initial SW-T3 database migration draft. It does not yet define final BLE bytes, API routes, or production cryptographic key handling. Those decisions belong in the contracts and ADRs before implementation.

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a branch or pull request. Repository ownership is documented in [OWNERSHIP.md](OWNERSHIP.md), the current BLE draft is documented in [contracts/ble/ble-contract.md](contracts/ble/ble-contract.md), and the database draft is defined by [services/backend/migrations/0001_initial_schema.sql](services/backend/migrations/0001_initial_schema.sql).
