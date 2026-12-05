import sys
from pathlib import Path

# Live script (real Gemini API / local DB), not part of pytest.
# Run from services/analytics-assistant:  .\.venv\Scripts\python.exe scripts\test_postgres.py
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import os
from pathlib import Path

import pandas as pd
import psycopg

from ce_analytics.sources import FrameSource

# Read local PostgreSQL credentials without printing them.
env = {}
for line in Path(__file__).resolve().parents[3] / ".env".read_text(encoding="utf-8-sig").splitlines():
    line = line.strip()
    if not line or line.startswith("#") or "=" not in line:
        continue
    key, value = line.split("=", 1)
    env[key.strip()] = value.strip().strip('"').strip("'")

with psycopg.connect(
    host="127.0.0.1",
    port=55432,
    dbname="ble_analytics_test",
    user=env["POSTGRES_USER"],
    password=env["POSTGRES_PASSWORD"],
) as conn:
    with conn.cursor() as cur:
        cur.execute("""
            SELECT
                event_id::text,
                occurred_at_device AS time,
                user_id::text,
                door_id::text,
                UPPER(decision) AS event,
                reason_code AS reason,
                NULL::double precision AS rssi,
                'device' AS source
            FROM access_events
        """)
        rows = cur.fetchall()
        columns = [column.name for column in cur.description]

df = pd.DataFrame(rows, columns=columns)
source = FrameSource(df)

print("PostgreSQL events:", len(source.records()))
print("Granted:", (source.records()["event"] == "GRANTED").sum())
print("Denied:", (source.records()["event"] == "DENIED").sum())

# Gemini AI Assistant
from ce_analytics.assistant.assistant import Assistant
from ce_analytics.assistant.gemini_router import GeminiRouter

router = GeminiRouter()

assistant = Assistant(
    router=router,
    source=source,
    role="admin",
)

question = "How many access events occurred in the last 24 hours?"

print("\nQuestion:", question)

answer = assistant.ask(question)

print("Selected function:", answer.function)
print("Arguments:", answer.args)
print("Answer:", answer.text)
print("Grounded:", answer.grounded)
