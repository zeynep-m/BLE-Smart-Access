"""Internal HTTP API of the CE analytics service (CE-T15, CE-T19).

Advisory only: nothing here is consulted when a credential is issued or a door
opens. Only the backend calls this service (X-Internal-Token), and it is the
backend that applies the dashboard user's permissions before forwarding the
role here. Contract: contracts/api/ce-analytics-internal.md.

    CE_DEV_MODE=1 uvicorn ce_analytics.api:app --port 8200

Router selection (CE-T14): set CE_ASSISTANT_ROUTER=gemini (and GEMINI_API_KEY)
to answer with Gemini function calling; the default is the offline
KeywordRouter, so the test suite never calls the real API.
"""

from __future__ import annotations

import hmac
import os
import time
import uuid
from typing import Literal

from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

from .assistant import Assistant, KeywordRouter
from .assistant.assistant import Router
from .assistant.gemini_router import GeminiRouter, GeminiUnavailableError
from .model import MODEL_VERSION, RiskModel
from .sources import FrameSource, LogSource, RestSource, from_access_logs

DEV_INTERNAL_TOKEN = "dev-internal-token"


class ScoreRequest(BaseModel):
    events: list[dict] = Field(default_factory=list)   # AccessLog objects; empty = pull from the backend
    contamination: float = Field(default=0.05, gt=0, lt=0.5)


class AskUser(BaseModel):
    id: str = Field(min_length=1, max_length=100)
    role: Literal["admin", "security"]                 # resolved by the backend from the JWT, never by the user


class AskRequest(BaseModel):
    question: str = Field(min_length=1, max_length=1000)              # contract: maxLength 1000
    conversationId: str | None = Field(default=None, max_length=100)
    user: AskUser
    events: list[dict] = Field(default_factory=list)


# Which key of each function's result holds its rows. The dashboard renders
# `data` straight into a table, so it is always a list of flat rows; totals
# and other summary values go in the answer text.
ROW_KEYS = {
    "top_risky_events": "events",
    "busiest_doors": "doors",
    "busiest_hours": "busiest_hours",
    "repeated_denials": "users",
    "door_denial_rates": "doors",
    "daily_access_trends": "daily",
    "suspicious_access_patterns": "patterns",
}


def to_rows(function: str | None, result: dict | None) -> list[dict]:
    """Turn a function result (dict) into the list of rows returned as `data`."""
    if not result:
        return []
    if function in ROW_KEYS:
        return list(result.get(ROW_KEYS[function], []))
    if function == "denial_reasons":
        return [{"reason": k, "count": v} for k, v in result.get("reasons", {}).items()]
    if function == "user_activity":
        row = {k: v for k, v in result.items() if k != "doors"}
        row["doors"] = ", ".join(result.get("doors", []))
        return [row]
    return [result]                                     # single-summary functions: one row


def make_router() -> Router:
    """KeywordRouter by default; GeminiRouter when CE_ASSISTANT_ROUTER=gemini."""
    if os.environ.get("CE_ASSISTANT_ROUTER", "keyword").lower() == "gemini":
        return GeminiRouter(model=os.environ.get("GEMINI_MODEL", "gemini-3.1-flash-lite"))
    return KeywordRouter()


def create_app(internal_token: str | None = None, source: LogSource | None = None,
               router: Router | None = None) -> FastAPI:
    token = internal_token or os.environ.get("CE_INTERNAL_TOKEN") or (
        DEV_INTERNAL_TOKEN if os.environ.get("CE_DEV_MODE") == "1" else None)
    if not token:
        raise RuntimeError("CE_INTERNAL_TOKEN is not set (or set CE_DEV_MODE=1 for local development)")
    backend_url = os.environ.get("CE_BACKEND_URL")
    backend_token = os.environ.get("CE_BACKEND_TOKEN", "")
    router = router or make_router()
    app = FastAPI(title="CE analytics service", version="2.0.0")
    state: dict = {"risk": None}

    def require_internal(x_internal_token: str | None = Header(default=None)) -> None:
        if not x_internal_token or not hmac.compare_digest(x_internal_token.encode("utf-8", "surrogateescape"), token.encode()):
            raise HTTPException(status_code=401, detail="missing or wrong X-Internal-Token")

    def events_source(rows: list[dict]) -> LogSource:
        if rows:
            return FrameSource(from_access_logs(rows), state["risk"])
        if source is not None:
            return source
        if backend_url:
            return RestSource(backend_url, backend_token, client_id=os.environ.get("CE_CLIENT_ID", "ce-assistant"),
                              client_secret=os.environ.get("CE_CLIENT_SECRET", ""))
        raise HTTPException(status_code=400, detail="no events given and CE_BACKEND_URL is not configured")

    @app.get("/healthz")
    def healthz() -> dict:
        return {"status": "ok", "service": "ce-analytics"}

    @app.post("/internal/v1/risk/score", dependencies=[Depends(require_internal)])
    def score(req: ScoreRequest) -> dict:
        """Batch job: fit the Isolation Forest on the given window and score every event."""
        src = events_source(req.events)
        df = src.records()
        if len(df) < 20:
            raise HTTPException(status_code=400, detail="need at least 20 events to score")
        t0 = time.perf_counter()
        scored = RiskModel(contamination=req.contamination).fit(df).score(df)
        state["risk"] = scored
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        return {"events": len(df), "flagged": int(scored.flagged.sum()),
                "seconds": round(time.perf_counter() - t0, 3),
                "scores": [{"logId": str(r.event_id), "score": float(r.risk), "label": r.risk_label,
                            "topFactors": list(r.top_factors), "scoredAt": now, "modelVersion": MODEL_VERSION}
                           for r in scored.itertuples()]}

    @app.post("/internal/v1/assistant/ask", dependencies=[Depends(require_internal)])
    def ask(req: AskRequest) -> dict:
        src = events_source(req.events)
        if getattr(src, "risk", None) is None:
            src.risk = state["risk"]
        try:
            ans = Assistant(router, src, role=req.user.role).ask(req.question)
        except GeminiUnavailableError as e:
            # Gemini down / timed out: say so instead of pretending the
            # question was refused (CE-T15). Never leak the error text.
            raise HTTPException(status_code=503, detail="assistant model is temporarily unavailable") from e
        return {"answer": ans.text, "conversationId": req.conversationId or str(uuid.uuid4()),
                "functionsUsed": [ans.function] if ans.function else [], "data": to_rows(ans.function, ans.result),
                "grounded": ans.grounded}

    return app


app = None
try:
    app = create_app()
except RuntimeError:
    pass
