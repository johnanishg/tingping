"""The example's FastAPI app: tingping, a SQLite device table and demo auth (see app.py)."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from settings import Settings
from sqlite_adapter import SqliteStorageAdapter
from tingping_core import AuthRequest, ClientIdentity, TingPingEngine, create_router
from tingping_core.drivers.webpush import VapidConfig

log = logging.getLogger("example")


def demo_authenticate(request: AuthRequest) -> ClientIdentity | None:
    """DEMO ONLY: trusts ``Bearer demo:<user_id>`` (or ``?access_token=demo:<user_id>``).

    In a real app, verify your session cookie or JWT here and return the user it
    belongs to. Everything else in this file stays the same.
    """
    token = request.headers.get("authorization", "").removeprefix("Bearer ") or request.query.get("access_token", "")
    if not token.startswith("demo:") or len(token) == len("demo:"):
        return None
    user_id = token.removeprefix("demo:")
    return ClientIdentity(user_id, tenant_id="comp_99")  # every demo user belongs to one demo company


def build_app(settings: Settings) -> FastAPI:
    storage = SqliteStorageAdapter(settings.database_path)
    engine = TingPingEngine(
        storage,
        producer_secrets={settings.producer_api_key: settings.producer_secret},
        vapid=VapidConfig(settings.vapid_subject, settings.vapid_public_key, settings.vapid_private_key),
    )
    engine.on("delivered", lambda e: log.info("delivered %s to %s via %s", e["message_id"], e["token"], e["channel"]))

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        log.info("producer API key %r; secret in %s", settings.producer_api_key, settings.data_dir / "secrets.json")
        yield
        await engine.close()
        storage.close()

    app = FastAPI(title="tingping example", lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_methods=["GET", "POST"],
        allow_headers=["authorization", "content-type"],
    )
    app.include_router(create_router(engine, authenticate=demo_authenticate))
    app.state.engine = engine

    @app.get("/")
    async def index() -> dict[str, str]:
        return {"tingping": "/tingping/health", "data_dir": str(Path(settings.data_dir))}

    return app
