# GitHub setup

## Branches

- `main` contains reviewed work that runs.
- Use short-lived branches named for the team and WBS task, for example `feat/sw/SW-T21-ble-client`.
- Do not create permanent department branches.

## Issues

Create one issue per task. Include the WBS task ID, one accountable owner, supporting teammates, dependencies, acceptance criteria, and the affected interface or component.

## Pull requests

Describe what changed, how it was checked, and any API, BLE, credential, offline-sync, event, database, firmware, or hardware interface changes. Request review from every affected team.

## Repository settings

Enable branch protection for `main` after the initial team access is configured. Require pull-request review and passing checks before merging. Store credentials, private keys, and logs in approved secret storage, never in issues or the repository.
