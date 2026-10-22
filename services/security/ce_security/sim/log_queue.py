"""Door-side persistent queue of access records awaiting upload.

Guarantees the offline-preservation test relies on:
- a record is durable once append() returns, so a power cut cannot lose it;
- sequence numbers never repeat across reboots, because the next sequence
  number is persisted BEFORE the record that uses it (a crash in between leaves
  a harmless gap, never a reused number, which the server would discard as a
  duplicate);
- a torn last line from a crash mid-write is dropped and the file compacted
  before anything new is appended.
"""

from __future__ import annotations

import json
from pathlib import Path

from .file_store import append_line_durable, atomic_write_json, atomic_write_text, read_json, read_text


class LogQueue:
    def __init__(self, directory: Path):
        self.queue_path = directory / "log-queue.jsonl"
        self.meta_path = directory / "log-queue.meta.json"
        self.records: list[dict] = []
        self.next_seq = 1
        self._load()

    def _load(self) -> None:
        damaged = False
        for line in read_text(self.queue_path).split("\n"):
            if not line:
                continue
            try:
                r = json.loads(line)
                if not isinstance(r.get("seq"), int) or r["seq"] < 1:
                    raise ValueError
                self.records.append(r)
            except (ValueError, AttributeError):
                damaged = True
        meta = read_json(self.meta_path, {"next_seq": 1})
        max_seq = max((r["seq"] for r in self.records), default=0)
        self.next_seq = max(int(meta.get("next_seq", 1)), max_seq + 1)
        if damaged:
            self._rewrite()

    def _rewrite(self) -> None:
        atomic_write_text(self.queue_path, "".join(json.dumps(r) + "\n" for r in self.records))

    def append(self, record: dict) -> int:
        seq = self.next_seq
        self.next_seq += 1
        atomic_write_json(self.meta_path, {"next_seq": self.next_seq})
        full = {"seq": seq, **record}
        append_line_durable(self.queue_path, json.dumps(full))
        self.records.append(full)
        return seq

    def peek(self, limit: int = 50) -> list[dict]:
        return self.records[:limit]

    def ack(self, up_to_seq: int) -> None:
        before = len(self.records)
        self.records = [r for r in self.records if r["seq"] > up_to_seq]
        if len(self.records) != before:
            self._rewrite()

    def __len__(self) -> int:
        return len(self.records)
