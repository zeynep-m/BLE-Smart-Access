"""Synthetic access logs with labelled anomalies.

Stands in for real door logs until the system is deployed. The schema is the
analytics frame (see sources.py), i.e. AccessLog objects after from_access_logs(),
plus the two label columns, which real data will not have. Identifiers are
UUIDs in the synthetic namespace of database/seed.sql.

    python -m ce_analytics.generate_logs --days 14 --out data/access_logs.csv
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


def row(t: datetime, user: str, door: str, event: str, reason: str, rssi: float, label: int, kind: str) -> dict:
    return {"time": t, "user_id": user, "door_id": door, "event": event, "reason": reason,
            "rssi": round(float(rssi), 1), "label": label, "anomaly_type": kind}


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


def generate(days: int = 14, seed: int = 7, start: str = "2026-09-07") -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    people = make_people(rng)
    first = datetime.fromisoformat(start).replace(tzinfo=TZ)
    rows = []
    for d in range(days):
        day = first + timedelta(days=d)
        for p in people:
            rows += normal_day(rng, p, day)
        rows += anomalies(rng, people, day)
    df = pd.DataFrame(rows).sort_values("time", kind="stable").reset_index(drop=True)
    df.insert(0, "event_id", [str(uuid.uuid5(EVENT_NAMESPACE, f"{seed}:{i}")) for i in range(len(df))])
    return df


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=14)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--out", type=Path, default=Path(__file__).resolve().parents[1] / "data" / "access_logs.csv")
    a = ap.parse_args()
    df = generate(a.days, a.seed)
    a.out.parent.mkdir(parents=True, exist_ok=True)
    df.to_csv(a.out, index=False)
    print(f"{len(df)} events, {int(df.label.sum())} anomalous ({df.label.mean():.1%}) -> {a.out}")
    print(df[df.label == 1].anomaly_type.value_counts().to_string())


if __name__ == "__main__":
    main()
