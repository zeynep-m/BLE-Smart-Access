"""The door's rotating challenge, generated locally from its own timer.

A fresh random challenge is created each period. A challenge from period k
stays acceptable while the current period is < k + size. Nothing survives a
reboot: after a restart every old challenge is gone, so every credential issued
before the restart is stale. That is why the door needs neither an RTC nor a
persistent list of used nonces.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Callable

from ..protocol.constants import CHALLENGE_LEN


@dataclass
class RingEntry:
    epoch: int
    challenge: bytes
    seen: set[bytes] = field(default_factory=set)


class ChallengeRing:
    def __init__(self, period_ms: int, size: int, now_mono: Callable[[], int],
                 random_bytes: Callable[[int], bytes] = os.urandom):
        self.period_ms, self.size, self.now_mono, self.random_bytes = period_ms, size, now_mono, random_bytes
        self.entries: list[RingEntry] = []
        self._sync()

    def epoch_now(self) -> int:
        return self.now_mono() // self.period_ms

    def _sync(self) -> None:
        epoch = self.epoch_now()
        if not self.entries or self.entries[-1].epoch != epoch:
            self.entries.append(RingEntry(epoch, self.random_bytes(CHALLENGE_LEN)))
        self.entries = [e for e in self.entries if e.epoch > epoch - self.size]

    def current(self) -> bytes:
        self._sync()
        return self.entries[-1].challenge

    def find(self, challenge: bytes) -> RingEntry | None:
        self._sync()
        return next((e for e in self.entries if e.challenge == challenge), None)
