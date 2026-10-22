from __future__ import annotations

import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ce_security.config import DEV_MASTER_KEY  # noqa: E402
from ce_security.policy import (  # noqa: E402
    AccessContext,
    CheckAccessRequest,
    DoorContext,
    GrantContext,
    PolicyEngine,
    UserContext,
)
from ce_security.protocol.keys import derive_door_key  # noqa: E402
from ce_security.sim.clock import SimClock  # noqa: E402
from ce_security.sim.door import DoorSimulator  # noqa: E402

# Wednesday 7 October 2026, 10:00 in Istanbul (UTC+3).
SIM_START = datetime(2026, 10, 7, 7, 0, tzinfo=timezone.utc)
WEEKDAYS_8_20 = {"days": [1, 2, 3, 4, 5], "start": "08:00", "end": "20:00", "time_zone": "Europe/Istanbul"}
WEEKDAYS_9_17 = {"days": [1, 2, 3, 4, 5], "start": "09:00", "end": "17:00", "time_zone": "Europe/Istanbul"}


def uid(n: int) -> str:
    """The synthetic UUID namespace used by database/seed.sql."""
    return f"00000000-0000-4000-8000-{n:012d}"


USER = uid(2)
DOOR = uid(101)
DEVICE = uid(201)


def door_ctx(door=DOOR, door_status="active", device_id=DEVICE, device_status="active", policy_version=4):
    return DoorContext(door_id=door, door_status=door_status, device_id=device_id, device_status=device_status,
                       policy_version=policy_version)


def grant(schedule=None, status="active", door=DOOR, valid_from=None, valid_until=None, n=302):
    return GrantContext(grant_id=uid(n), door_id=door, access_role="member", grant_status=status,
                        valid_from=valid_from or datetime(2026, 1, 1, tzinfo=timezone.utc),
                        valid_until=valid_until, schedule_rule={} if schedule is None else schedule)


def request(challenge="00" * 16, user=USER, door=DOOR, *, user_ctx="default", door_ctx="default",
            grants=None, outstanding=None):
    ctx = AccessContext(
        user=UserContext(user_id=user, account_status="active") if user_ctx == "default" else user_ctx,
        door=(DoorContext(door_id=door, door_status="active", device_id=DEVICE, device_status="active", policy_version=4)
              if door_ctx == "default" else door_ctx),
        grants=[grant(WEEKDAYS_8_20)] if grants is None else grants,
        outstanding_credential=outstanding,
    )
    return CheckAccessRequest(user_id=user, door_id=door, challenge=challenge, context=ctx)


class Clock:
    def __init__(self, at: datetime):
        self.at = at

    def __call__(self) -> datetime:
        return self.at

    def advance(self, seconds: float) -> None:
        self.at += timedelta(seconds=seconds)


@pytest.fixture
def clock():
    return Clock(SIM_START)


@pytest.fixture
def engine(clock):
    return PolicyEngine(DEV_MASTER_KEY, now=clock)


@pytest.fixture
def sim_clock():
    return SimClock(SIM_START)


@pytest.fixture
def make_door(tmp_path, sim_clock):
    counter = {"n": 0}

    def _make(door_id=DOOR, storage=None, **kw):
        counter["n"] += 1
        d = DoorSimulator(door_id, derive_door_key(DEV_MASTER_KEY, door_id),
                          storage or tmp_path / f"door{counter['n']}", sim_clock, **kw)
        d.last_sync_uptime = d.uptime_ms()        # start freshly synced unless a test says otherwise
        return d

    return _make
