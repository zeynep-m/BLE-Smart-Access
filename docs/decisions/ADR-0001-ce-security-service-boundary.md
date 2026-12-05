# ADR-0001: CE security service is a separate, stateless Python/FastAPI service

- Status: Proposed
- Owner: Computer Engineering (Umut)
- Reviewers: Software Engineering (backend), advisor
- Affected contracts: `contracts/api/ce-security-internal.md`, `contracts/credentials`

## Context

The report (Sections 3.1–3.3, WBS CE-T1, CE-T7, CE-T17, CE-T18) defines the security and intelligence components as independent services written in Python with FastAPI, which the Node.js backend coordinates. `services/backend/README.md` adds that the backend is the only component that accesses PostgreSQL and that the CE policy service receives the minimum request context it needs through an internal API. Allow/deny rules and ticket issuance must live in one authoritative CE boundary.

## Decision

1. `services/security` is a FastAPI service reachable only from the backend, authenticated with a shared `X-Internal-Token` (secret store / `.env`, never Git).
2. It is **stateless** and never opens a database connection. For each credential request the backend sends the user, door, grant and outstanding-credential rows as `context`; the service returns the decision and, on GRANTED, the signed credential plus the `credential_issuances` row to insert.
3. The service is the only holder of the master key. It also signs door revocation lists and verifies door log batches, so no other component needs key material.
4. The backend persists everything and enforces the atomic parts (expire + insert in one transaction, partial unique index), as `docs/architecture/data-model.md` already describes.
5. Analytics (`services/analytics-assistant`) is a second FastAPI service with the same calling rules; it reads events through the backend API.

## Consequences

- No duplicated policy logic in route handlers; the backend only gathers rows and stores results.
- One extra internal HTTP hop per credential request (a few ms on the same host; inside the < 500 ms CE budget).
- The backend must send complete context. Missing context fails closed (for example no grants means `NO_PERMISSION`).
- The previous Node.js prototype of the CE layer is retired; behaviour and tests were ported to Python, and the C core keeps matching it through shared test vectors.
