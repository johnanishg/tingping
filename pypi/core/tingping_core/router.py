"""FastAPI integration: every tingping endpoint on an ``APIRouter`` (PROTOCOL.md §2, §6)."""

from __future__ import annotations

import contextlib
import inspect
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any, Union

from fastapi import APIRouter, FastAPI, Request, WebSocket
from fastapi.responses import JSONResponse, Response
from starlette.websockets import WebSocketDisconnect, WebSocketState

from .engine import TingPingEngine
from .errors import TingPingError
from .jsonutil import dumps, parse_json_body
from .models import ClientIdentity
from .protocol import MAX_BODY_BYTES, CloseCode, ErrorCode


@dataclass(frozen=True)
class AuthRequest:
    """What the ``authenticate`` hook receives."""

    method: str
    #: Path relative to the tingping prefix, e.g. ``/devices/register`` or ``/ws``.
    path: str
    #: Case-insensitive request headers.
    headers: Mapping[str, str]
    #: Query parameters (``access_token`` on WebSocket handshakes).
    query: Mapping[str, str]
    #: The underlying Starlette ``Request`` or ``WebSocket``.
    connection: Request | WebSocket


IdentityResult = Union[ClientIdentity, Mapping[str, Any], None]
#: Bridges tingping to your auth (PROTOCOL.md §3.2): return the caller's identity, or None to reject.
Authenticate = Callable[[AuthRequest], Union[IdentityResult, Awaitable[IdentityResult]]]

_ROUTES = {
    "/health": "GET",
    "/vapid-public-key": "GET",
    "/devices/register": "POST",
    "/devices/unregister": "POST",
    "/dispatch": "POST",
    "/ws": "GET",
}
_ALL_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]


class _JSON(JSONResponse):
    """Compact JSON with JavaScript number formatting, like the npm server."""

    def render(self, content: Any) -> bytes:
        return dumps(content).encode("utf-8")


def _json(status: int, body: Any, headers: Mapping[str, str] | None = None) -> Response:
    response = _JSON(body, status_code=status, headers=dict(headers or {}))
    response.headers["cache-control"] = "no-store"
    return response


def _error(status: int, code: ErrorCode, message: str, headers: Mapping[str, str] | None = None) -> Response:
    return _json(status, {"error": {"code": code, "message": message}}, headers)


def _to_identity(value: IdentityResult) -> ClientIdentity | None:
    if value is None or isinstance(value, ClientIdentity):
        return value
    user_id = value.get("user_id")
    if not isinstance(user_id, str) or not user_id:
        raise TypeError("authenticate() must return a ClientIdentity or a mapping with a non-empty 'user_id'")
    tenant_id = value.get("tenant_id")
    return ClientIdentity(user_id, tenant_id if isinstance(tenant_id, str) else None)


async def _read_body(request: Request) -> bytes:
    declared = request.headers.get("content-length")
    if declared is not None and declared.isdigit() and int(declared) > MAX_BODY_BYTES:
        raise TingPingError(413, "PAYLOAD_TOO_LARGE", f"body exceeds {MAX_BODY_BYTES} bytes")
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > MAX_BODY_BYTES:
            raise TingPingError(413, "PAYLOAD_TOO_LARGE", f"body exceeds {MAX_BODY_BYTES} bytes")
        chunks.append(chunk)
    return b"".join(chunks)


class _StarletteTransport:
    def __init__(self, websocket: WebSocket) -> None:
        self._ws = websocket

    async def send_text(self, text: str) -> None:
        await self._ws.send_text(text)

    async def close(self, code: int, reason: str) -> None:
        gone = WebSocketState.DISCONNECTED
        if self._ws.application_state != gone and self._ws.client_state != gone:
            await self._ws.close(code, reason)


def create_router(
    engine: TingPingEngine,
    *,
    authenticate: Authenticate | None = None,
    prefix: str = "/tingping",
) -> APIRouter:
    """All tingping endpoints under ``prefix``.

    ``app.include_router(create_router(engine, authenticate=my_auth))``. Without
    ``authenticate`` the client endpoints are open (local development only). Add
    Starlette's ``CORSMiddleware`` to the app for browser clients on other origins.
    """
    prefix = "" if prefix in ("", "/") else "/" + prefix.strip("/")
    router = APIRouter(prefix=prefix)

    async def identify(connection: Request | WebSocket, method: str, path: str) -> ClientIdentity | bool | None:
        """The caller's identity, None in unauthenticated mode, or False when rejected."""
        if authenticate is None:
            if not engine.warned_unauthenticated:
                engine.warned_unauthenticated = True
                engine.logger.warning(
                    "no authenticate hook configured: client endpoints are UNAUTHENTICATED. "
                    "Do not use this in production."
                )
            return None
        result = authenticate(AuthRequest(method, path, connection.headers, connection.query_params, connection))
        if inspect.isawaitable(result):
            result = await result
        identity = _to_identity(result)
        return False if identity is None else identity

    async def guarded(handler: Callable[[], Awaitable[Response]]) -> Response:
        try:
            return await handler()
        except TingPingError as error:
            headers = {"connection": "close"} if error.status == 413 else None
            return _error(error.status, error.code, error.message, headers)
        except Exception:
            engine.logger.exception("unhandled error in tingping handler")
            return _error(500, "INTERNAL_ERROR", "internal server error")

    @router.api_route("/health", methods=["GET", "HEAD"])
    async def health() -> Response:
        return _json(200, {"status": "ok"})

    @router.api_route("/vapid-public-key", methods=["GET", "HEAD"])
    async def vapid_public_key() -> Response:
        key = engine.get_vapid_public_key()
        if key is None:
            return _error(404, "NOT_CONFIGURED", "Web Push (VAPID) is not configured")
        return _json(200, {"public_key": key})

    @router.post("/dispatch", status_code=202)
    async def dispatch(request: Request) -> Response:
        async def run() -> Response:
            raw = await _read_body(request)
            result = await engine.handle_dispatch_request(request.headers, raw)
            return _json(202, result)

        return await guarded(run)

    async def device_endpoint(request: Request, path: str) -> Response:
        async def run() -> Response:
            identity = await identify(request, request.method, path)
            if identity is False:
                return _error(401, "UNAUTHENTICATED", "authentication required")
            body = parse_json_body(await _read_body(request))
            who = identity if isinstance(identity, ClientIdentity) else None
            if path == "/devices/register":
                record = await engine.register_device(body, who)
                return _json(200, {"status": "ok", "token": record.token})
            await engine.unregister_device(body, who)
            return _json(200, {"status": "ok"})

        return await guarded(run)

    @router.post("/devices/register")
    async def register(request: Request) -> Response:
        return await device_endpoint(request, "/devices/register")

    @router.post("/devices/unregister")
    async def unregister(request: Request) -> Response:
        return await device_endpoint(request, "/devices/unregister")

    @router.api_route("/ws", methods=["GET", "HEAD"])
    async def ws_over_http() -> Response:
        return _error(426, "UPGRADE_REQUIRED", "use a WebSocket upgrade for /ws", {"upgrade": "websocket"})

    @router.websocket("/ws")
    async def ws(websocket: WebSocket) -> None:
        # Accept first: rejections must reach the client as close codes (PROTOCOL.md §6.1).
        await websocket.accept()
        transport = _StarletteTransport(websocket)
        identity: ClientIdentity | None = None
        if authenticate is not None:
            try:
                result = await identify(websocket, "GET", "/ws")
            except Exception:
                engine.logger.exception("authenticate hook raised during WebSocket handshake")
                result = False
            if result is False or result is None:
                await transport.close(CloseCode.UNAUTHENTICATED, "UNAUTHENTICATED")
                return
            assert isinstance(result, ClientIdentity)
            identity = result
        params = websocket.query_params
        session = await engine.accept_connection(transport, params.get("user_id"), params.get("device_id"), identity)
        if session is None:
            return
        code = 1005
        try:
            while True:
                message = await websocket.receive()
                if message["type"] == "websocket.disconnect":
                    code = int(message.get("code") or 1005)
                    break
                text = message.get("text")
                if text is not None and len(text) * 4 > MAX_BODY_BYTES and len(text.encode()) > MAX_BODY_BYTES:
                    session.close(1009, "MESSAGE_TOO_BIG")
                    continue
                engine.handle_client_message(session, text)
        except WebSocketDisconnect as disconnect:
            code = disconnect.code
        except RuntimeError:
            code = 1006  # the socket was closed underneath us
        finally:
            engine.connection_closed(session, code)

    # Protocol envelopes instead of the framework's default 404 / 405 bodies.
    for path, allowed in _ROUTES.items():
        others = [m for m in _ALL_METHODS if m != allowed and not (allowed == "GET" and m == "HEAD")]

        def make(path: str = path, allowed: str = allowed) -> Callable[[], Awaitable[Response]]:
            async def method_not_allowed() -> Response:
                return _error(405, "METHOD_NOT_ALLOWED", f"{path} only accepts {allowed}", {"allow": allowed})

            return method_not_allowed

        router.add_api_route(path, make(), methods=others, include_in_schema=False)

    if prefix:

        @router.api_route("/{rest:path}", methods=_ALL_METHODS, include_in_schema=False)
        async def not_found(rest: str) -> Response:
            return _error(404, "NOT_FOUND", f"no tingping endpoint at /{rest}")

    return router


def create_app(
    engine: TingPingEngine,
    *,
    authenticate: Authenticate | None = None,
    prefix: str = "/tingping",
    cors_origins: list[str] | None = None,
) -> FastAPI:
    """A standalone FastAPI app serving tingping, closing the engine on shutdown."""

    @contextlib.asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        yield
        await engine.close()

    app = FastAPI(title="tingping", lifespan=lifespan)
    if cors_origins:
        from starlette.middleware.cors import CORSMiddleware

        app.add_middleware(
            CORSMiddleware,
            allow_origins=cors_origins,
            allow_methods=["GET", "POST", "OPTIONS"],
            allow_headers=["Authorization", "Content-Type", "X-API-Key", "X-Timestamp", "X-Signature"],
        )
    app.include_router(create_router(engine, authenticate=authenticate, prefix=prefix))
    return app


__all__ = ["AuthRequest", "Authenticate", "create_app", "create_router"]
