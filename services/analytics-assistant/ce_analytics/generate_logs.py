"""Synthetic access logs with labelled anomalies.

Stands in for real door logs until the system is deployed. The schema is the
analytics frame (see sources.py), i.e. AccessLog objects after from_access_logs(),
plus three label columns, which real data will not have: `label` (1 = attack),
`anomaly_type` and `campaign` (one id per multi-day attack, "" otherwise).
Identifiers are UUIDs in the synthetic namespace of database/seed.sql.

Like the real door (services/security/ce_security/sim/door.py), a record has no
user_id when the door refused the credential before its signature was checked
(UNVERIFIED reasons): the door cannot know who it was.

Two families of attacks:
* quick anomalies (`anomalies`): bursts, off-hours entries, hopping, single probes;
* slow and stealthy campaigns (`slow_campaigns`, CE ML task 18): one attempt a day
  for several working days, each event unremarkable on its own. See
  docs/architecture/ce-slow-attack-scenarios.md.

    python -m ce_analytics.generate_logs --days 14 --out data/access_logs.csv
    python -m ce_analytics.generate_logs --days 28 --slow-campaigns 10 --out data/slow.csv
"""
from __future__ import annotations

import argparse
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pandas as pd

TZ = timezone(timedelta(hours=3))  # Istanbul, no DST


def uid(n: int) -> str:
    """Synthetic UUID namespace shared with database/seed.sql."""
    return f"00000000-0000-4000-8000-{n:012d}"


EVENT_NAMESPACE = uuid.UUID("2d1f4f3c-7a0e-4f5b-8c61-3b0f5f3a9e21")
DOORS = [uid(n) for n in (101, 102, 103, 104, 105, 106)]
SECURITY_REASONS = ["REPLAYED", "BAD_SIGNATURE", "STALE_CHALLENGE", "WRONG_DOOR"]
# Door reasons decided before the credential's signature is verified: the door logs no user.
UNVERIFIED = {"BAD_FORMAT", "TOO_FAR", "WRONG_DOOR", "STALE_CHALLENGE", "BAD_SIGNATURE"}
SLOW_KINDS = ["slow_probe", "account_sharing", "revoked_retry", "slow_forgery", "time_drift"]


@dataclass
class Person:
    user_id: str
    role: str
    home_doors: list[str]
    peak_hours: list[float]
    events_per_day: float
    rows: list = field(default_factory=list)


def make_people(rng: np.random.Generator) -> list[Person]:
    people, n_user = [], 1
    for role, n, rate, peaks in [
        ("staff", 40, 3.0, [9.0, 13.5, 17.0]),
        ("student", 50, 2.5, [10.0, 14.0]),
        ("admin", 5, 1.5, [11.0, 15.0]),
    ]:
        for _ in range(n):
            pool = [DOORS[i] for i in ((2, 3, 4, 5) if role == "admin" else (0, 1, 3, 4))]
            homes = list(rng.choice(pool, size=int(rng.integers(1, 3)), replace=False))
            people.append(Person(uid(10_000 + n_user), role, [str(d) for d in homes], peaks, rate))
            n_user += 1
    return people


def row(t: datetime, user: str | None, door: str, event: str, reason: str, rssi: float, label: int, kind: str,
        campaign: str = "") -> dict:
    return {"time": t, "user_id": None if reason in UNVERIFIED else user, "door_id": door, "event": event,
            "reason": reason, "rssi": round(float(rssi), 1), "label": label, "anomaly_type": kind,
            "campaign": campaign}


def normal_day(rng, p: Person, day: datetime) -> list[dict]:
    if day.weekday() >= 5 and rng.random() > 0.1:
        return []
    out = []
    for _ in range(rng.poisson(p.events_per_day)):
        hour = float(np.clip(rng.normal(rng.choice(p.peak_hours), 0.9), 8.0, 19.5))
        t = day + timedelta(hours=hour)
        door = str(rng.choice(p.home_doors))
        if rng.random() < 0.03:  # honest mistakes: tapping from too far
            out.append(row(t, p.user_id, door, "DENIED", "TOO_FAR", rng.normal(-82, 3), 0, ""))
            t += timedelta(seconds=float(rng.uniform(3, 12)))
        out.append(row(t, p.user_id, door, "GRANTED", "OK", rng.normal(-55, 6), 0, ""))
    return out


def anomalies(rng, people: list[Person], day: datetime) -> list[dict]:
    out = []
    for _ in range(int(rng.integers(1, 4))):
        p = people[int(rng.integers(len(people)))]
        kind = rng.choice(["off_hours", "unusual_door", "denial_burst", "rapid_hopping", "late_single", "single_probe"])
        base = day + timedelta(hours=float(rng.uniform(9, 17)))
        if kind == "off_hours":
            t = day + timedelta(hours=float(rng.uniform(1, 5)))
            granted = p.role == "admin"
            out.append(row(t, p.user_id, str(rng.choice(p.home_doors)), "GRANTED" if granted else "DENIED",
                           "OK" if granted else "OUTSIDE_SCHEDULE", rng.normal(-55, 6), 1, kind))
        elif kind == "unusual_door":
            others = [d for d in DOORS if d not in p.home_doors]
            door = str(rng.choice(others))
            for k in range(int(rng.integers(1, 4))):
                out.append(row(base + timedelta(seconds=40 * k), p.user_id, door, "DENIED", "NO_PERMISSION",
                               rng.normal(-55, 6), 1, kind))
        elif kind == "denial_burst":  # someone trying a captured or forged credential
            door = str(rng.choice(p.home_doors))
            for k in range(int(rng.integers(4, 8))):
                out.append(row(base + timedelta(seconds=float(rng.uniform(5, 15)) * k), p.user_id, door, "DENIED",
                               str(rng.choice(SECURITY_REASONS)), rng.normal(-60, 8), 1, kind))
        elif kind == "late_single":  # subtle: one granted entry a few hours outside the person's habit
            t = day + timedelta(hours=float(rng.choice([6.0, 6.5, 20.5, 21.5])))
            out.append(row(t, p.user_id, str(rng.choice(p.home_doors)), "GRANTED", "OK", rng.normal(-55, 6), 1, kind))
        elif kind == "single_probe":  # subtle: one denied try at a door that is not theirs, daytime
            door = str(rng.choice([d for d in DOORS if d not in p.home_doors]))
            out.append(row(base, p.user_id, door, "DENIED", "NO_PERMISSION", rng.normal(-55, 6), 1, kind))
        else:  # rapid_hopping: one identity at several doors within a minute
            doors = rng.choice(DOORS, size=3, replace=False)
            for k, door in enumerate(doors):
                out.append(row(base + timedelta(seconds=20 * k), p.user_id, str(door), "GRANTED", "OK",
                               rng.normal(-55, 6), 1, kind))
    return out


def _habit_hour(rng, p: Person) -> float:
    """A time this person would plausibly badge in: the attacks below hide inside it."""
    return float(np.clip(rng.normal(rng.choice(p.peak_hours), 0.9), 8.0, 19.5))


def _working_days(first: datetime, d0: int, length: int, days: int) -> list[datetime]:
    """Up to `length` working days from day d0, never past the last generated day."""
    out = []
    for d in range(d0, days):
        day = first + timedelta(days=d)
        if day.weekday() < 5:
            out.append(day)
        if len(out) == length:
            break
    return out


def slow_campaigns(rng, people: list[Person], first: datetime, days: int, n: int, start_day: int = 0) -> list[dict]:
    """Slow and stealthy attacks: at most one or two events a day, on 4-6 working days, at
    ordinary hours. Kinds rotate so every kind gets the same count.

    slow_probe       an insider asks once a day for a door outside their role, rotating doors (NO_PERMISSION)
    account_sharing  one identity used by two people: two doors 3-8 minutes apart, daily
    revoked_retry    a revoked user asks for a credential once a day (USER_REVOKED)
    slow_forgery     forged / replayed-challenge attempts at one door, 1-2 a day, no user id
    time_drift       a user's entries creep later every day, from evening towards night
    """
    out = []
    for c in range(n):
        kind = SLOW_KINDS[c % len(SLOW_KINDS)]
        length = int(rng.integers(4, 7))                     # working days
        d0 = int(rng.integers(start_day, max(start_day + 1, days - length - 2)))
        p = people[int(rng.integers(len(people)))]
        cid = f"{kind}-{c}"
        role_pool = [str(d) for d in (DOORS[2:6] if p.role == "admin" else [DOORS[i] for i in (0, 1, 3, 4)])]
        foreign = [d for d in DOORS if d not in p.home_doors and d not in role_pool] or \
                  [d for d in DOORS if d not in p.home_doors]
        target = str(rng.choice(DOORS))
        for k, day in enumerate(_working_days(first, d0, length, days)):
            home = str(rng.choice(p.home_doors))
            t = day + timedelta(hours=_habit_hour(rng, p))
            if kind == "slow_probe":
                door = str(foreign[k % len(foreign)])
                out.append(row(t, p.user_id, door, "DENIED", "NO_PERMISSION", rng.normal(-55, 6), 1, kind, cid))
            elif kind == "account_sharing":
                other = str(rng.choice([d for d in role_pool if d != home]))
                out.append(row(t, p.user_id, home, "GRANTED", "OK", rng.normal(-55, 6), 1, kind, cid))
                out.append(row(t + timedelta(minutes=float(rng.uniform(3, 8))), p.user_id, other, "GRANTED", "OK",
                               rng.normal(-55, 6), 1, kind, cid))
            elif kind == "revoked_retry":
                out.append(row(t, p.user_id, home, "DENIED", "USER_REVOKED", rng.normal(-55, 6), 1, kind, cid))
            elif kind == "slow_forgery":
                for _ in range(int(rng.integers(1, 3))):
                    tt = day + timedelta(hours=float(rng.uniform(9, 18)))
                    reason = str(rng.choice(["BAD_SIGNATURE", "STALE_CHALLENGE"]))
                    out.append(row(tt, None, target, "DENIED", reason, rng.normal(-62, 8), 1, kind, cid))
            else:  # time_drift: starts an hour after the person's last usual peak, ~40 min later each day
                t = day + timedelta(hours=max(p.peak_hours) + 1.0 + 0.66 * k)
                out.append(row(t, p.user_id, home, "GRANTED", "OK", rng.normal(-55, 6), 1, kind, cid))
    return out


def generate(days: int = 14, seed: int = 7, start: str = "2026-09-07", slow: int = 0,
             slow_start_day: int = 0) -> pd.DataFrame:
    """`slow` multi-day campaigns are placed between `slow_start_day` and the last day.
    With slow=0 the output is the original quick-anomaly data set."""
    rng = np.random.default_rng(seed)
    people = make_people(rng)
    first = datetime.fromisoformat(start).replace(tzinfo=TZ)
    rows = []
    for d in range(days):
        day = first + timedelta(days=d)
        for p in people:
            rows += normal_day(rng, p, day)
        rows += anomalies(rng, people, day)
    if slow:
        rows += slow_campaigns(np.random.default_rng([seed, 18]), people, first, days, slow, slow_start_day)
    df = pd.DataFrame(rows).sort_values("time", kind="stable").reset_index(drop=True)
    df.insert(0, "event_id", [str(uuid.uuid5(EVENT_NAMESPACE, f"{seed}:{i}")) for i in range(len(df))])
    return df


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=14)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--slow-campaigns", type=int, default=0, help="number of slow, multi-day attack campaigns")
    ap.add_argument("--out", type=Path, default=Path(__file__).resolve().parents[1] / "data" / "access_logs.csv")
    a = ap.parse_args()
    df = generate(a.days, a.seed, slow=a.slow_campaigns)
    a.out.parent.mkdir(parents=True, exist_ok=True)
    df.to_csv(a.out, index=False)
    print(f"{len(df)} events, {int(df.label.sum())} anomalous ({df.label.mean():.1%}) -> {a.out}")
    print(df[df.label == 1].anomaly_type.value_counts().to_string())


if __name__ == "__main__":
    main()
