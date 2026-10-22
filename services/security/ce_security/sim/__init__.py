"""Simulators for components other teams own, used until the real ones exist:
the ESP32-C3 door (EEE) and the clocks. Not imported by the service itself."""

from .clock import RealClock, SimClock  # noqa: F401
from .door import DoorSimulator, PresentResult  # noqa: F401
