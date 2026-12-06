"""Schedule rules for access grants (access_grants.schedule_rule, JSONB).

The format is the `Schedule` object of the shared API contract
(contracts/api/openapi.yaml), stored as is:

    {}                                             no time restriction (the schema default)
    {"days": ["MON","TUE","WED","THU","FRI"], "startTime": "08:00", "endTime": "20:00",
     "timezone": "Europe/Istanbul"}                one weekly window

`timezone` defaults to Europe/Istanbul. `endTime` is exclusive. If startTime is
later than endTime the window runs overnight: "22:00"-"06:00" on FRI covers
FRI 22:00 until SAT 06:00. `endTime` "00:00" therefore means "until midnight".
Anything else is a malformed rule: the engine treats it as not granting access
(fail closed) and says so in the response detail.
"""

from __future__ import annotations

import re
from datetime import datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

DEFAULT_TZ = "Europe/Istanbul"
DAYS = ("MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN")
_HHMM = re.compile(r"^([01][0-9]|2[0-3]):([0-5][0-9])$")


class ScheduleError(ValueError):
    pass


def _minutes(hhmm: object) -> int:
    m = _HHMM.match(hhmm) if isinstance(hhmm, str) else None
    if not m:
        raise ScheduleError(f"bad time {hhmm!r}, expected HH:MM (00:00-23:59)")
    return int(m.group(1)) * 60 + int(m.group(2))


def _window_matches(w: dict, at: datetime) -> bool:
    unknown = set(w) - {"days", "startTime", "endTime", "timezone"}
    if unknown:
        raise ScheduleError(f"unknown schedule fields {sorted(unknown)}")
    tz_name = w.get("timezone", DEFAULT_TZ)
    try:
        tz = ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, ValueError, TypeError, OSError) as e:
        raise ScheduleError(f"unknown timezone {tz_name!r}") from e
    days = w.get("days")
    if (not isinstance(days, list) or not days or len(set(days)) != len(days)
            or not all(isinstance(d, str) and d in DAYS for d in days)):
        raise ScheduleError("days must be a non-empty list of unique MON..SUN")
    day_numbers = {DAYS.index(d) + 1 for d in days}              # ISO: Mon = 1
    start, end = _minutes(w.get("startTime")), _minutes(w.get("endTime"))
    if start == end:
        raise ScheduleError("empty window (startTime == endTime); use {} for 24/7")

    local = at.astimezone(tz)
    day = local.isoweekday()
    minute = local.hour * 60 + local.minute
    if start < end:
        return day in day_numbers and start <= minute < end
    prev_day = 7 if day == 1 else day - 1
    return (day in day_numbers and minute >= start) or (prev_day in day_numbers and minute < end)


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
    return _window_matches(rule, at)
