# Security service (Computer Engineering)

Credential checks, authorization policy, revocation, and offline rules. Python 3.11+ with FastAPI, as in the report (Section 3.3, CE-T1). Internal service: only the backend calls it.

| What | Where | WBS |
|---|---|---|
| Access Policy Engine: `checkAccess()`, reason codes, schedules | `ce_security/policy/` | CE-T3, CE-T7 |
| Credential format, HMAC-SHA256 signing and verification, per-door keys | `ce_security/protocol/` | CE-T2, CE-T6 |
| Revocation lists (signed, versioned, rollback-proof) | `ce_security/sync/revocation.py` | CE-T8 |
| Door log batches → `access_events` rows | `ce_security/sync/log_batch.py` | CE-T13 |
| Internal HTTP API | `ce_security/api/app.py` | CE-T17, CE-T18 |
| Door simulator for offline scenarios (stand-in for the ESP32-C3) | `ce_security/sim/` | CE-T9 |
| C test vectors for the firmware core | `tools/gen_test_vectors.py` | CE-T6, CE-T12 |

The service never connects to PostgreSQL: the backend sends the rows it needs and stores what it returns ([ADR-0001](../../docs/decisions/ADR-0001-ce-security-service-boundary.md)). Contracts: [internal API](../../contracts/api/ce-security-internal.md), [credentials](../../contracts/credentials/README.md), [offline sync](../../contracts/offline-sync/README.md), [events](../../contracts/events/README.md).

## Setup and test

```sh
cd services/security
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -r requirements-dev.txt
python -m pytest                                         # 89 tests + 1 known gap (xfail), MitM: docs/architecture/ce-mitm-tests.md
```

## Run locally

```sh
CE_DEV_MODE=1 uvicorn ce_security.api.app:app --port 8100     # Windows PowerShell: $env:CE_DEV_MODE="1"; uvicorn ...
```

Open http://localhost:8100/docs for the interactive API. `CE_DEV_MODE=1` uses public development secrets; any shared or deployed instance must set:

| Variable | Meaning |
|---|---|
| `CE_MASTER_KEY` | 64 hex characters. Generate with `python -c "import secrets; print(secrets.token_hex(32))"`. Never commit it. |
| `CE_INTERNAL_TOKEN` | shared secret the backend sends as `X-Internal-Token` |

Docker: `docker build -t ce-security services/security` then `docker run -e CE_MASTER_KEY=... -e CE_INTERNAL_TOKEN=... -p 8100:8100 ce-security`.

## Firmware test vectors

After any change to the credential format or the door checks:

```sh
python services/security/tools/gen_test_vectors.py
make -C firmware/esp32-c3/host_test        # C core must agree with Python step by step
```

## End-to-end with the other teams simulated

See [tests/integration/ce_access_flow](../../tests/integration/ce_access_flow/README.md): demo, random-scenario trace, and integration tests with a stand-in for the backend shaped after the shared schema.
