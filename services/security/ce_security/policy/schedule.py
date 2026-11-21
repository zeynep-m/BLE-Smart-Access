"""Schedule rules for access grants (access_grants.schedule_rule, JSONB).

Accepted forms (the CE policy contract, see contracts/credentials):

    {}                                   no time restriction (the schema default)
    {"always": true}                     same, written explicitly
    {"days": [1,2,3,4,5], "start": "08:00", "end": "20:00", "time_zone": "Europe/Istanbul"}
    {"windows": [ <window>, <window>, ... ]}   allowed if any window matches

days use ISO numbering (Mon = 1 ... Sun = 7). "end" may be "24:00". If start is
later than end the window runs overnight: "22:00"-"06:00" on day D covers
D 22:00 until D+1 06:00. "time_zone" defaults to Europe/Istanbul; "timeZone"
is accepted as an alias. Anything else is a malformed rule: the engine treats
it as not granting access (fail closed) and reports POLICY_INVALID.
"""

from __future__ import annotations

import re
from datetime import datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

DEFAULT_TZ = "Europe/Istanbul"
_HHMM = re.compile(r"^(\d{2}):(\d{2})$")


class ScheduleError(ValueError):
    pass


def _minutes(hhmm: object) -> int:
    m = _HHMM.match(hhmm) if isinstance(hhmm, str) else None
    if not m:
        raise ScheduleError(f"bad time {hhmm!r}, expected HH:MM")
    h, mm = int(m.group(1)), int(m.group(2))
    if mm > 59 or h * 60 + mm > 24 * 60:
        raise ScheduleError(f"bad time {hhmm!r}")
    return h * 60 + mm


def _window_matches(w: dict, at: datetime) -> bool:
    if not isinstance(w, dict):
        raise ScheduleError("window must be an object")
    if w.get("always") is True:
        return True
    tz_name = w.get("time_zone", w.get("timeZone", DEFAULT_TZ))
    try:
        tz = ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, ValueError, TypeError) as e:
        raise ScheduleError(f"unknown time zone {tz_name!r}") from e
    days = w.get("days")
    if not isinstance(days, list) or not days or not all(isinstance(d, int) and 1 <= d <= 7 for d in days):
        raise ScheduleError("days must be a non-empty list of 1..7")
    start, end = _minutes(w.get("start")), _minutes(w.get("end"))
    if start == end:
        raise ScheduleError("empty window (start == end); use {} or {\"always\": true} for 24/7")

    local = at.astimezone(tz)
    day = local.isoweekday()
    minute = local.hour * 60 + local.minute
    if start < end:
        return day in days and start <= minute < end
    prev_day = 7 if day == 1 else day - 1
    return (day in days and minute >= start) or (prev_day in days and minute < end)


def validate_schedule(rule: object) -> None:
    """Raise ScheduleError if the rule is malformed."""
    is_within_schedule(rule, datetime(2026, 1, 5, 12, 0, tzinfo=ZoneInfo("UTC")))


def is_within_schedule(rule: object, at: datetime) -> bool:
    """True if ``at`` (timezone-aware) falls inside ``rule``. Raises ScheduleError
    for malformed rules."""
    if at.tzinfo is None:
        raise ValueError("at must be timezone-aware")
    if rule is None:
        raise ScheduleError("schedule_rule is null; use {} for no restriction")
    if rule == {}:
        return True
    if not isinstance(rule, dict):
        raise ScheduleError("schedule_rule must be an object")
    if "windows" in rule:
        windows = rule["windows"]
        if not isinstance(windows, list) or not windows:
            raise ScheduleError("windows must be a non-empty list")
        results = [_window_matches(w, at) for w in windows]   # validate every window
        return any(results)
    return _window_matches(rule, at)
