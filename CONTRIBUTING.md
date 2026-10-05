# Contributing

## Before you start

1. Find or create the GitHub issue for the task.
2. For shared work, identify one lead owner and list supporting teammates in the issue.
3. Read the relevant contract before coding: `database/schema.sql` or `docs/interfaces/ble-contract.md`.

## Branches

Create a task branch from the latest `main`:

```sh
git switch main
git pull --ff-only
git switch -c sw-t3/database-schema
```

Use `<task-id>/<short-description>` names. Department-specific permanent branches are intentionally not used.

## Pull requests

A pull request must include:

- What changed and why.
- How it was checked, including commands and results.
- Any database, BLE, API, or other interface changes.
- Links to the related issue.

Keep pull requests focused and merge reviewed work into `main` continuously.

## Secrets and personal data

Never commit real passwords, tokens, signing keys, private keys, or personal access logs. Use ignored `.env` files for local values and fictional seed data for development. Check the staged diff before pushing:

```sh
git diff --cached --check
git status --short
```

## Database changes

Update the schema and ER diagram together. Recreate the local database after schema changes:

```sh
docker compose -f database/docker-compose.yml down -v
docker compose -f database/docker-compose.yml up -d
```

Document backward-incompatible changes in the pull request.
