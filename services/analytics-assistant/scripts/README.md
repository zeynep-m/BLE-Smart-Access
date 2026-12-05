# Live scripts (not part of pytest)

These call the real Gemini API (`GEMINI_API_KEY`) or the local test database
(`ble_analytics_test`, port 55432). CI does not run them. Run them from
`services/analytics-assistant`:

    .\.venv\Scripts\python.exe scripts\test_task15_gemini_security.py
    .\.venv\Scripts\python.exe scripts\test_task19_gemini.py
    .\.venv\Scripts\python.exe scripts\test_gemini.py
    .\.venv\Scripts\python.exe scripts\test_postgres.py
