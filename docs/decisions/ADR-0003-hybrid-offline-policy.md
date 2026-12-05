# ADR-0003: How the hybrid online/offline policy is realized

- Status: Proposed, needs advisor sign-off (AD-T1)
- Owner: Computer Engineering (Sıla, Umut)
- Reviewers: Software Engineering, EEE, advisor
- Affected contracts: `contracts/offline-sync`, `contracts/events`, `contracts/credentials`

## Context

The report asks for: online verification as the default; signed and time-limited offline authorization under defined conditions; mandatory review of anything approved offline; the option to turn offline mode off per door (Sections 3.1, 3.2, 7.1; AD-T1). Section 3.2 also fixes that authorization happens when the credential is issued and that the door verifies locally, bounded by its last revocation sync.

## Decision

1. **Online by default.** Every credential is issued online by the CE policy engine at request time. Nothing is pre-issued or cached on the phone.
2. **Signed, time-limited authorization = the credential.** The door verifies it locally: HMAC, door id, rotating challenge (≤ 60 s), RSSI, local revocation list. No backend call at the moment of access.
3. **Offline state of a door.** A door is offline if it has not completed a revocation-list sync since boot, or its last sync is older than `max_sync_age` (default 10 minutes). Each fetch carries a fresh door nonce (proposed query parameter) that the signed list must echo, so replaying a captured list cannot make an offline door look synced.
4. **Mandatory review.** Events decided while offline carry `offline: true` (proposed log field) → `access_events.offline_review_required`. The dashboard lists them for an administrator.
5. **Per-door switch.** `offlineMode = enabled` (default) verifies and flags; `offlineMode = disabled` refuses with door reason `OFFLINE_NOT_ALLOWED` (code 9) while offline. Recommended `disabled` for high-security doors (server room).

## Consequences

- The phone needs connectivity to obtain a credential. If the phone is offline, access is not possible; this is the intended reading of "online by default" and should be confirmed with the advisor (open question OQ-10).
- Exposure after a revocation is bounded by the credential lifetime (60 s) and, in `disabled` mode, by `max_sync_age`.
- New column requests for the backend (door settings columns already in the contract's `PATCH /doors/{id}/settings`; `access_events.offline_review_required`), see `docs/architecture/ce-schema-requests.md`.
