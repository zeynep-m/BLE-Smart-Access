"""Wires the CE services to stand-ins for everything other teams build.

    CE security service (real, services/security)   <- HTTP (FastAPI TestClient) <-  FakeBackend (Software stand-in)
    PhoneSimulator (mobile app stand-in)  -> FakeBackend -> credential -> DoorSimulator (ESP32-C3 stand-in)
"""

from __future__ import annotations

import base64
import sys
import tempfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "services" / "security"))

import warnings  # noqa: E402

warnings.filterwarnings("ignore", message=".*httpx.*")          # starlette TestClient deprecation noise
from fastapi.testclient import TestClient  # noqa: E402

from ce_security.api.app import create_app  # noqa: E402
from ce_security.config import DEV_MASTER_KEY, Settings  # noqa: E402
from ce_security.protocol.keys import derive_door_key  # noqa: E402
from ce_security.sim.clock import SimClock  # noqa: E402
from ce_security.sim.door import DoorSimulator  # noqa: E402

from fake_backend import INTERNAL_TOKEN, DoorTransport, FakeBackend, uid  # noqa: E402

# Wednesday 7 October 2026, 10:00 in Istanbul.
SIM_START = datetime(2026, 10, 7, 7, 0, tzinfo=timezone.utc)


class PhoneSimulator:
    """Stand-in for the iOS app: read the advertisement, ask the backend
    (logged in as `user_id`), hand the credential to the door over "BLE"."""

    def __init__(self, backend: FakeBackend, user_id: str):
        self.backend, self.user_id = backend, user_id

    def request(self, door: DoorSimulator) -> dict:
        """Which door the user means is known to the app from the scan: it maps the advertised
        door bleId to the door's UUID through the backend (GET /me/doors)."""
        ad = door.advertisement()
        door_id = self.backend._one("doors", ble_id=ad["door_ble_id"])["door_id"]
        return self.backend.request_credential(self.user_id, door_id, ad["challenge"])

    def present(self, door: DoorSimulator, blob: str, rssi: float):
        return door.present(base64.urlsafe_b64decode(blob + "=" * (-len(blob) % 4)), rssi)

    def open(self, door: DoorSimulator, rssi: float):
        r = self.request(door)
        return r, (self.present(door, r["credential"]["blob"], rssi) if r["decision"] == "GRANTED" else None)


@dataclass
class World:
    clock: SimClock
    ce: TestClient
    backend: FakeBackend
    transport: DoorTransport
    storage: Path

    def door(self, n: int, name: str | None = None, **kw) -> DoorSimulator:
        """The door whose row is uid(n) in the fake database (101 -> doors.ble_id 1, ...)."""
        ble = self.backend._one("doors", door_id=uid(n))["ble_id"]
        return DoorSimulator(ble, derive_door_key(DEV_MASTER_KEY, ble),
                             self.storage / (name or str(n)), self.clock, **kw)

    def phone(self, n: int) -> PhoneSimulator:
        return PhoneSimulator(self.backend, uid(n))


def build_world(storage: Path | None = None, start: datetime = SIM_START) -> World:
    clock = SimClock(start)
    ce = TestClient(create_app(Settings(master_key=DEV_MASTER_KEY, internal_token=INTERNAL_TOKEN), now=clock.wall))
    backend = FakeBackend(ce=ce, now=clock.wall)
    storage = storage or Path(tempfile.mkdtemp(prefix="ce-world-"))
    return World(clock, ce, backend, DoorTransport(backend), storage)
