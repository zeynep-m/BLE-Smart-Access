import sys
from pathlib import Path

# Live script (real Gemini API / local DB), not part of pytest.
# Run from services/analytics-assistant:  .\.venv\Scripts\python.exe scripts\test_gemini.py
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pandas as pd

from ce_analytics.sources import FrameSource
from ce_analytics.assistant.assistant import Assistant
from ce_analytics.assistant.gemini_router import GeminiRouter


# 1. Ornek erisim kayitlari
data = [
    {
        "event_id": "event-1",
        "time": "2026-10-30T10:00:00Z",
        "user_id": "user-1",
        "door_id": "door-1",
        "event": "GRANTED",
        "reason": "",
        "rssi": -55,
        "source": "device",
    },
    {
        "event_id": "event-2",
        "time": "2026-10-30T11:00:00Z",
        "user_id": "user-2",
        "door_id": "door-1",
        "event": "DENIED",
        "reason": "NO_PERMISSION",
        "rssi": -70,
        "source": "device",
    },
    {
        "event_id": "event-3",
        "time": "2026-10-30T12:00:00Z",
        "user_id": "user-3",
        "door_id": "door-2",
        "event": "GRANTED",
        "reason": "",
        "rssi": -60,
        "source": "device",
    },
]

# 2. Verileri DataFrame'e donustur
df = pd.DataFrame(data)

# 3. Veri kaynagini olustur
source = FrameSource(df)

# 4. Gemini Router'i olustur
router = GeminiRouter()

# 5. Assistant'i admin yetkisiyle baslat
assistant = Assistant(
    router=router,
    source=source,
    role="admin",
)

# 6. Dogal dilde soru sor
question = "How many access events occurred in the last 24 hours?"

print("Question:", question)

answer = assistant.ask(question)

# 7. Sonuclari goster
print("Selected function:", answer.function)
print("Arguments:", answer.args)
print("Answer:", answer.text)
print("Grounded:", answer.grounded)
