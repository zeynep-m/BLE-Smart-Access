"""Fill an empty backend database with synthetic door events, to run score_job against the real backend.

    python scripts/seed_backend_db.py --days 21 --out data/seed.sql --labels data/labels.csv
    psql -h localhost -U postgres -d <db> -v ON_ERROR_STOP=1 -f data/seed.sql

The database must have every migration of services/backend/migrations applied and hold no users, doors or
events yet. The events come from ce_analytics.generate_logs, moved so the last one is an hour ago (inside
score_job's 30-day window). labels.csv keeps the generator's labels by AccessLog id (`evt-<event_id>`), so
the stored scores can be compared with them afterwards. Development data only: never run it on a real database.
See docs/architecture/ce-score-job-backend-run.md.
"""
from __future__ import annotations

import argparse
import sys
import uuid
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ce_analytics.generate_logs import generate  # noqa: E402


def seed_sql(logs: pd.DataFrame) -> str:
    """INSERTs for users, doors, one active device per door and the events (decision lower-case, as stored)."""
    out = ["BEGIN;"]
    for u in sorted(logs.user_id.dropna().unique()):
        out.append(f"INSERT INTO users (user_id, email, email_normalized) VALUES ('{u}', '{u}@example.test', '{u}@example.test');")
    device = {}
    for i, door in enumerate(sorted(logs.door_id.unique()), start=1):
        device[door] = str(uuid.uuid5(uuid.NAMESPACE_URL, f"seed-device:{door}"))
        out.append(f"INSERT INTO doors (door_id, display_name) VALUES ('{door}', 'Door {i}');")
        out.append(f"INSERT INTO door_devices (device_id, door_id, device_ref) VALUES ('{device[door]}', '{door}', 'seed-{i}');")
    seq: dict[str, int] = {}
    for r in logs.itertuples():
        seq[r.door_id] = seq.get(r.door_id, 0) + 1
        user = f"'{r.user_id}'" if isinstance(r.user_id, str) else "NULL"
        rssi = "NULL" if pd.isna(r.rssi) else int(round(r.rssi))
        out.append("INSERT INTO access_events (event_id, door_id, device_id, device_sequence, user_id, decision, reason_code, "
                   f"occurred_at_device, rssi_dbm) VALUES ('{r.event_id}', '{r.door_id}', '{device[r.door_id]}', "
                   f"{seq[r.door_id]}, {user}, '{r.event.lower()}', '{r.reason}', '{r.time.isoformat()}', {rssi});")
    out.append("COMMIT;")
    return "\n".join(out) + "\n"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--days", type=int, default=21)
    ap.add_argument("--seed", type=int, default=11)
    ap.add_argument("--out", type=Path, required=True, help="SQL file to write")
    ap.add_argument("--labels", type=Path, help="also write the labels as CSV (logId, label, anomaly_type)")
    a = ap.parse_args()
    logs = generate(days=a.days, seed=a.seed)
    t = pd.to_datetime(logs["time"], utc=True)
    logs["time"] = t + (pd.Timestamp.now("UTC").floor("s") - pd.Timedelta(hours=1) - t.max())
    a.out.write_text(seed_sql(logs), encoding="utf-8")
    if a.labels:
        pd.DataFrame({"logId": "evt-" + logs.event_id.astype(str), "label": logs.label,
                      "anomaly_type": logs.anomaly_type}).to_csv(a.labels, index=False)
    print(f"{len(logs)} events, {logs.user_id.nunique()} users, {logs.door_id.nunique()} doors, "
          f"{int(logs.label.sum())} labelled anomalies -> {a.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
