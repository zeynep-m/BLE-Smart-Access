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

        result = fn.run(self.source, **clean)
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
