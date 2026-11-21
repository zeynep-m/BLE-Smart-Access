"""Two clocks, because the backend and the door see time differently.

wall() -- real date and time; only the backend and the CE service have it.
mono() -- milliseconds from an arbitrary origin; all the door has (its own
          timer, no RTC). It is never compared with wall().
"""

from __future__ import annotations

import time
from datetime import datetime, timedelta, timezone


class RealClock:
    def wall(self) -> datetime:
        return datetime.now(timezone.utc)

    def mono(self) -> int:
        return int(time.monotonic() * 1000)


class SimClock:
    """Controllable clock for tests and demos. advance() moves both together."""

    def __init__(self, start: datetime):
        if start.tzinfo is None:
            raise ValueError("start must be timezone-aware")
        self._wall = start
        self._mono = 1_000_000

    def wall(self) -> datetime:
        return self._wall

    def mono(self) -> int:
        return self._mono

    def set_wall(self, at: datetime) -> None:
        self._wall = at

    def advance(self, ms: int) -> "SimClock":
        self._wall += timedelta(milliseconds=ms)
        self._mono += ms
        return self
