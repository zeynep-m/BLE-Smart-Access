"""Internal HTTP API of the CE security service (FastAPI).

Only the backend calls this service; the mobile app, the dashboard and the
doors talk to the backend. The full contract is contracts/api/ce-security-internal.md.

    uvicorn ce_security.api.app:app --port 8100        (with CE_DEV_MODE=1 for local use)
"""

from __future__ import annotations

import hmac
from datetime import datetime
from typing import Callable, Optional

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import AwareDatetime, BaseModel, Field

from ..config import Settings, load_settings
from ..policy.engine import PolicyEngine, utc_now
from ..policy.models import CheckAccessRequest, CheckAccessResponse
from ..protocol.constants import CREDENTIAL_TTL_S, CREDENTIAL_VERSION
from ..protocol.keys import KEY_ID, canonical_uuid, derive_door_key
from ..sync.log_batch import verify_log_batch
from ..sync.revocation import build_revocation_message


class SignRevocationsRequest(BaseModel):
    door_id: str
    version: int = Field(ge=0)                 # door_devices.policy_version
    user_ids: list[str] = Field(default_factory=list)
    nonce: str                                 # 32 hex chars the door sent with its fetch (freshness)


class SignRevocationsResponse(BaseModel):
    door_id: str
    version: int
    body: str                                  # send to the door byte-for-byte
    tag: str                                   # send in the X-CE-Tag header


class VerifyLogBatchRequest(BaseModel):
    door_id: str
    device_id: str                             # which door_devices row the upload came from
    body: str                                  # exact request body the door sent
    tag: str                                   # the door's X-CE-Tag header
    received_at: Optional[AwareDatetime] = None   # backend receipt time (with offset); defaults to now


def create_app(settings: Settings | None = None, now: Callable[[], datetime] = utc_now,
               random_bytes: Callable[[int], bytes] | None = None) -> FastAPI:
    settings = settings or load_settings()
    engine = PolicyEngine(settings.master_key, now=now, **({"random_bytes": random_bytes} if random_bytes else {}))
    app = FastAPI(title="CE security service", version="2.0.0",
                  description="Access policy, credential issuance, revocation lists and log-batch verification.")

    def require_internal(x_internal_token: str | None = Header(default=None)) -> None:
        if not x_internal_token or not hmac.compare_digest(x_internal_token.encode("utf-8", "surrogateescape"),
                                                           settings.internal_token.encode()):
            raise HTTPException(status_code=401, detail="missing or wrong X-Internal-Token")

    @app.get("/healthz")
    def healthz() -> dict:
        return {"status": "ok", "service": "ce-security", "credential_version": CREDENTIAL_VERSION,
                "credential_ttl_s": CREDENTIAL_TTL_S, "key_id": KEY_ID, "dev_mode": settings.dev_mode}

    @app.post("/internal/v1/access/check", response_model=CheckAccessResponse,
              response_model_exclude_none=True, dependencies=[Depends(require_internal)])
    def check_access(req: CheckAccessRequest) -> CheckAccessResponse:
        """checkAccess(): decide, and on ALLOW return the signed credential plus the
        credential_issuances row the backend must insert before answering the app."""
        return engine.check_access(req)

    @app.post("/internal/v1/revocation-lists/sign", response_model=SignRevocationsResponse,
              dependencies=[Depends(require_internal)])
    def sign_revocations(req: SignRevocationsRequest):
        try:
            door_id = canonical_uuid(req.door_id)
            msg = build_revocation_message(door_id, req.version, req.user_ids,
                                           derive_door_key(settings.master_key, door_id), req.nonce)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
        return SignRevocationsResponse(door_id=door_id, version=req.version, body=msg.body, tag=msg.tag)

    @app.post("/internal/v1/log-batches/verify", dependencies=[Depends(require_internal)])
    def verify_logs(req: VerifyLogBatchRequest):
        try:
            door_id = canonical_uuid(req.door_id)
            device_id = canonical_uuid(req.device_id)
        except ValueError as e:
            raise HTTPException(status_code=400, detail="door_id and device_id must be UUIDs") from e
        res = verify_log_batch(req.body, req.tag, derive_door_key(settings.master_key, door_id),
                               door_id, device_id, req.received_at or now())
        if not res.ok:
            return JSONResponse(status_code=401 if res.reason == "BAD_TAG" else 400,
                                content={"ok": False, "error": res.reason})
        return {"ok": True, "ack_up_to": res.ack_up_to, "events": res.events}

    return app


def _default_app() -> FastAPI:
    return create_app()


app = None
try:  # importing the module without configuration should not crash tooling
    app = _default_app()
except RuntimeError:
    pass
