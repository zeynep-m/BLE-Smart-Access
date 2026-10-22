# CE access flow: end-to-end with the other teams simulated

Runs the real CE security service (over HTTP, in-process) against stand-ins for what the other teams are building:

| Stand-in | Replaces | File |
|---|---|---|
| `FakeBackend` | Software's Node.js backend + PostgreSQL (same tables and uniqueness rules as `0001_initial_schema.sql`, seed rows from `database/seed.sql`) | `fake_backend.py` |
| `PhoneSimulator` | the iOS app | `world.py` |
| `DoorSimulator` | the ESP32-C3 (BLE, RSSI, flash, relay); same checks as the C core | `services/security/ce_security/sim/door.py` |

Remove a stand-in as soon as the real component exists; the contracts in `contracts/` are what the real ones must keep.

## Commands (from the repository root)

```sh
pip install -r services/security/requirements-dev.txt
python -m pytest tests/integration/ce_access_flow        # 8 end-to-end tests
python tests/integration/ce_access_flow/demo.py          # narrated walkthrough
python tests/integration/ce_access_flow/trace.py         # one random scenario, every step and value
python tests/integration/ce_access_flow/trace.py 10      # ten scenarios + summary
python tests/integration/ce_access_flow/trace.py seed=16 # replay a scenario exactly
```

`trace.py` shows, for each scenario: the door advertisement, the app's request, the backend's database reads, the internal call to the CE service with the full context, every policy check with its value, the issuance insert, the 104 credential bytes field by field, every door check with its value, the flash record, and the background sync (revocation list and log upload) down to the `access_events` insert.
