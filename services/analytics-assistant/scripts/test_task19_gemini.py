import sys
from pathlib import Path

# Live script (real Gemini API / local DB), not part of pytest.
# Run from services/analytics-assistant:  .\.venv\Scripts\python.exe scripts\test_task19_gemini.py
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ce_analytics.assistant.gemini_router import (
    GeminiRouter,
    GeminiUnavailableError,
)
from ce_analytics.assistant.functions import allowed_for


router = GeminiRouter()

questions = [
    (
        "Which doors have the most access attempts?",
        "busiest_doors",
    ),
    (
        "What are the busiest access hours?",
        "busiest_hours",
    ),
    (
        "Which users have the most denied attempts?",
        "repeated_denials",
    ),
    (
        "Which door has the highest denial rate?",
        "door_denial_rates",
    ),
    (
        "Show daily access trends for the last 7 days.",
        "daily_access_trends",
    ),
    (
        "How many access attempts happened outside working hours?",
        "after_hours_access",
    ),
    (
        "Summarize access activity for user u1.",
        "user_access_summary",
    ),
    (
        "Which users made repeated denied attempts within 10 minutes?",
        "suspicious_access_patterns",
    ),
    (
        "Which users made 2 denied attempts within 10 minutes?",
        "suspicious_access_patterns",
    ),
]

passed = 0
failed = 0
unavailable = 0

for index, (question, expected) in enumerate(questions, 1):
    print(f"\nQuestion {index}: {question}")

    try:
        result = router.route(
            question,
            allowed_for("admin"),
        )

    except GeminiUnavailableError as e:
        print("Result: API UNAVAILABLE")
        print("Details:", str(e))
        unavailable += 1
        continue

    if result is None:
        print("Result: FAIL")
        print("Reason: No valid function selected")
        failed += 1
        continue

    function_name, arguments = result

    print("Selected function:", function_name)
    print("Arguments:", arguments)

    success = function_name == expected

    # Varsayilan threshold kontrolu
    if index == 8 and success:
        success = arguments.get("threshold") == 3

    # Kullanici acikca threshold=2 istediginde
    if index == 9 and success:
        success = arguments.get("threshold") == 2

    # Varsayilan mesai saatleri kontrolu
    if index == 6 and success:
        success = (
            arguments.get("start_hour", 9) == 9
            and arguments.get("end_hour", 18) == 18
        )

    if success:
        passed += 1
        print("Result: PASS")
    else:
        failed += 1
        print("Result: FAIL")


print("\n" + "=" * 40)
print("TASK 19 GEMINI TEST RESULTS")
print("=" * 40)

print("Total questions:", len(questions))
print("Passed:", passed)
print("Failed:", failed)
print("API unavailable:", unavailable)

print("=" * 40)

if failed == 0 and unavailable == 0:
    print("ALL TESTS PASSED")
elif failed == 0:
    print("NO ROUTING FAILURES")
    print("Some questions could not be tested due to API availability.")
else:
    print("SOME TESTS FAILED")
