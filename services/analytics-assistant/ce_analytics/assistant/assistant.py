"""Natural-language assistant for administrators.

Pipeline:  question -> router picks ONE permitted function + arguments
           -> permission and argument checks (the router is never trusted)
           -> function runs -> answer -> grounding check.

The router is the only place a language model belongs. KeywordRouter is an
offline stand-in so everything runs without an API key; swap in an LLM router
with the same `route()` signature (sketch at the bottom).
"""
from __future__ import annotations

import re
import uuid
from dataclasses import dataclass
from typing import Protocol

from .functions import REGISTRY, Function, LogSource, allowed_for

NUMBER = re.compile(r"-?\d+(?:\.\d+)?")
UUID_RE = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"


class Router(Protocol):
    def route(self, question: str, functions: list[Function]) -> tuple[str, dict] | None: ...


@dataclass
class Answer:
    text: str
    function: str | None
    args: dict
    result: dict | None
    grounded: bool


def numbers_in(value) -> set[str]:
    """Every number that appears anywhere in a function result."""
    if isinstance(value, dict):
        return set().union(*(numbers_in(k) | numbers_in(v) for k, v in value.items())) if value else set()
    if isinstance(value, (list, tuple, set)):
        return set().union(*(numbers_in(v) for v in value)) if value else set()
    if isinstance(value, bool) or value is None:
        return set()
    return set(NUMBER.findall(str(value)))


def is_grounded(text: str, result: dict) -> bool:
    """True if every number in the answer text appears in the function result."""
    return set(NUMBER.findall(text)) <= numbers_in(result)


class Assistant:
    def __init__(self, router: Router, source: LogSource, role: str):
        self.router, self.source, self.role = router, source, role

    def ask(self, question: str) -> Answer:
        permitted = allowed_for(self.role)
        choice = self.router.route(question, permitted)
        if choice is None:
            names = ", ".join(f.description.split(".")[0].lower() for f in permitted)
            return Answer(f"I can answer questions about: {names}.", None, {}, None, True)

        name, args = choice
        fn = REGISTRY.get(name)
        if fn is None or self.role not in fn.roles:
            return Answer("That information is not available to your role.", name, args, None, True)
        clean = {k: v for k, v in args.items()
                 if k in fn.params and isinstance(v, fn.params[k]) and (fn.params[k] is not str or _is_uuid(v))}
        if clean != args:
            return Answer("I could not interpret that request.", name, args, None, True)

        try:
            result = fn.run(self.source, **clean)
        except ValueError:
            # Out-of-range arguments (e.g. days=0) are refused, not a crash.
            return Answer("I could not interpret that request.", name, args, None, True)
        text = render(name, result)
        return Answer(text, name, clean, result, is_grounded(text, result))


def _is_uuid(v: str) -> bool:
    """String arguments are identifiers; anything else is refused."""
    try:
        return str(uuid.UUID(v)) == v.lower()
    except (ValueError, AttributeError):
        return False


def render(name: str, r: dict) -> str:
    """Template answers: every number comes straight from `r`."""
    if name == "count_events":
        where = f" at door {r['door_id']}" if r["door_id"] is not None else ""
        return f"In the last {r['hours']} hours{where}: {r['granted']} granted, {r['denied']} denied."
    if name == "denial_reasons":
        if not r["reasons"]:
            return f"No denials in the last {r['hours']} hours."
        parts = ", ".join(f"{k} {v}" for k, v in r["reasons"].items())
        return f"Denials in the last {r['hours']} hours by reason: {parts}."
    if name == "user_activity":
        doors = ", ".join(str(d) for d in r["doors"]) or "none"
        return (f"User {r['user_id']} in the last {r['hours']} hours: {r['events']} events, "
                f"{r['denied']} denied; doors {doors}.")
    if name == "top_risky_events":
        if not r["events"]:
            return "No risk scores are available yet."
        rows = "; ".join(f"event {e['event_id']} (user {e['user_id']}, door {e['door_id']}, {e['reason']}, risk {e['risk']})"
                         for e in r["events"])
        return f"Most unusual events (advisory only): {rows}."

    # Task 19 question types. Numbers are copied from `r` unchanged so the
    # grounding check stays meaningful (no rounding, no percentages).
    if name == "busiest_doors":
        if not r["doors"]:
            return f"No access attempts in the last {r['hours']} hours."
        rows = ", ".join(f"door {d['door_id']} ({d['attempts']} attempts)" for d in r["doors"])
        return f"Busiest doors in the last {r['hours']} hours: {rows}."
    if name == "busiest_hours":
        if not r["busiest_hours"]:
            return f"No access attempts in the last {r['hours']} hours."
        rows = ", ".join(f"hour {h['hour_utc']} UTC ({h['attempts']} attempts)" for h in r["busiest_hours"][:5])
        return f"Busiest hours in the last {r['hours']} hours: {rows}."
    if name == "repeated_denials":
        if not r["users"]:
            return f"No denied attempts in the last {r['hours']} hours."
        rows = ", ".join(f"user {u['user_id']} ({u['denials']} denials)" for u in r["users"])
        return f"Users with the most denials in the last {r['hours']} hours: {rows}."
    if name == "door_denial_rates":
        if not r["doors"]:
            return f"No access attempts in the last {r['hours']} hours."
        rows = ", ".join(f"door {d['door_id']}: {d['denied']} of {d['attempts']} denied (rate {d['denial_rate']})"
                         for d in r["doors"])
        return f"Denial rates in the last {r['hours']} hours: {rows}."
    if name == "daily_access_trends":
        if not r["daily"]:
            return f"No access events in the last {r['days']} days."
        rows = "; ".join(f"{d['date']}: {d['granted']} granted, {d['denied']} denied" for d in r["daily"])
        return f"Daily access over the last {r['days']} days: {rows}."
    if name == "after_hours_access":
        return (f"In the last {r['hours']} hours, outside working hours {r['working_hours']} {r['timezone']}: "
                f"{r['outside_attempts']} attempts, {r['outside_denied']} denied.")
    if name == "user_access_summary":
        return (f"User {r['user_id']} in the last {r['hours']} hours: {r['total']} attempts, "
                f"{r['granted']} granted, {r['denied']} denied, {r['unique_doors']} different doors.")
    if name == "suspicious_access_patterns":
        if not r["patterns"]:
            return f"No suspicious repeated denials in the last {r['hours']} hours."
        rows = ", ".join(f"user {m['user_id']} ({m['denials_in_window']} denials within {m['window_minutes']} minutes)"
                         for m in r["patterns"])
        return f"Suspicious repeated denials in the last {r['hours']} hours: {rows}."
    return "Done."


class KeywordRouter:
    """Offline stand-in for the LLM. Deliberately simple."""

    def route(self, question: str, functions: list[Function]) -> tuple[str, dict] | None:
        q = question.lower()
        names = {f.name for f in functions}
        hours = int(m.group(1)) if (m := re.search(r"(\d+)\s*(?:hours?|saat)", q)) else 24
        if "week" in q or "hafta" in q:
            hours = 168
        user = re.search(r"(?:user|kullanıcı)\s*#?(" + UUID_RE + ")", q)
        door = re.search(r"(?:door|kapı)\s*#?(" + UUID_RE + ")", q)

        if user:
            return "user_activity", {"user_id": user.group(1), "hours": hours}
        if any(w in q for w in ("risk", "suspicious", "unusual", "şüpheli")):
            return "top_risky_events", {"limit": 5}
        if any(w in q for w in ("why", "reason", "neden")) and "denial_reasons" in names:
            return "denial_reasons", {"hours": hours}
        if any(w in q for w in ("how many", "count", "kaç")):
            args = {"hours": hours}
            if door:
                args["door_id"] = door.group(1)
            return "count_events", args
        return None


# --- LLM router sketch --------------------------------------------------------
# class LLMRouter:
#     """Give the model the permitted functions as tools; accept exactly one
#     tool call; return (name, arguments). Never let it answer in free text with
#     numbers of its own — the Assistant renders the answer from the result."""
#     def route(self, question, functions):
#         tools = [{"name": f.name, "description": f.description,
#                   "input_schema": {"type": "object", "properties": {k: {"type": "integer"} for k in f.params}}}
#                  for f in functions]
#         ...call the model with `tools`, read the single tool_use block...
#         return name, arguments   # or None if the model declined
