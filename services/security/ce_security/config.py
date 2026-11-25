"""Service configuration from environment variables.

CE_MASTER_KEY       64 hex characters (32 bytes). Signs every credential, revocation
                    list and log-batch check. Keep it in a secret store, never in Git.
CE_INTERNAL_TOKEN   Shared secret the backend sends in the X-Internal-Token header.
                    The service is internal: only the backend may call it.
CE_DEV_MODE=1       Local development only: missing values fall back to fixed,
                    public development values and a warning is logged.
"""

from __future__ import annotations

import hashlib
import logging
import os
from dataclasses import dataclass

log = logging.getLogger("ce_security")

# Public on purpose: these exist so the demo and tests run without setup.
DEV_MASTER_KEY = hashlib.sha256(b"ce-security development master key - not for production").digest()
DEV_INTERNAL_TOKEN = "dev-internal-token"


@dataclass(frozen=True)
class Settings:
    master_key: bytes
    internal_token: str
    dev_mode: bool = False


def load_settings(env: dict[str, str] | None = None) -> Settings:
    env = dict(os.environ if env is None else env)
    dev = env.get("CE_DEV_MODE") == "1"
    key_hex = env.get("CE_MASTER_KEY", "")
    token = env.get("CE_INTERNAL_TOKEN", "")

    if key_hex:
        try:
            key = bytes.fromhex(key_hex)
        except ValueError as e:
            raise RuntimeError("CE_MASTER_KEY must be hex") from e
        if len(key) < 32:
            raise RuntimeError("CE_MASTER_KEY must be at least 32 bytes (64 hex characters)")
    elif dev:
        key = DEV_MASTER_KEY
        log.warning("CE_DEV_MODE: using the public development master key")
    else:
        raise RuntimeError("CE_MASTER_KEY is not set (or set CE_DEV_MODE=1 for local development)")

    if not token:
        if not dev:
            raise RuntimeError("CE_INTERNAL_TOKEN is not set (or set CE_DEV_MODE=1 for local development)")
        token = DEV_INTERNAL_TOKEN
        log.warning("CE_DEV_MODE: using the public development internal token")
    return Settings(master_key=key, internal_token=token, dev_mode=dev)
