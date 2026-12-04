from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest
import websockets
from fastapi import FastAPI
from server import serve

from tingping_core import (
    AuthRequest,
    ClientIdentity,
    InMemoryStorageAdapter,
    TingPingEngine,
    compute_signature,
    create_app,
    create_router,
)
from tingping_core.drivers.webpush import VapidConfig, generate_vapid_keys


def bearer_auth(request: AuthRequest) -> ClientIdentity | None:
    token = request.headers.get("authorization", "").removeprefix("Bearer ") or request.query.get("access_token", "")
    return ClientIdentity(token[4:]) if token.startswith("jwt:") else None


@pytest.fixture
async def engine() -> AsyncIterator[TingPingEngine]:
    e = TingPingEngine(InMemoryStorageAdapter(), producer_secrets={"tp_key": "secret"})
    yield e
    await e.close()


def client(app: FastAPI) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


REGISTER = {"user_id": "usr_1", "platform": "android", "token": "dev_1"}


# ------------------------------------------------------------------- HTTP


async def test_health_and_vapid_key(engine: TingPingEngine) -> None:
    async with client(create_app(engine)) as http:
        health = await http.get("/tingping/health")
        assert health.status_code == 200 and health.json() == {"status": "ok"}
        assert health.headers["cache-control"] == "no-store"
        missing = await http.get("/tingping/vapid-public-key")
        assert missing.status_code == 404 and missing.json()["error"]["code"] == "NOT_CONFIGURED"

    keys = generate_vapid_keys()
    with_vapid = TingPingEngine(
        InMemoryStorageAdapter(), vapid=VapidConfig("mailto:a@b.c", keys["public_key"], keys["private_key"])
    )
    async with client(create_app(with_vapid)) as http:
        found = await http.get("/tingping/vapid-public-key")
        assert found.json() == {"public_key": keys["public_key"]}
    await with_vapid.close()


async def test_register_and_unregister_with_auth(engine: TingPingEngine) -> None:
    async with client(create_app(engine, authenticate=bearer_auth)) as http:
        denied = await http.post("/tingping/devices/register", json=REGISTER)
        assert denied.status_code == 401 and denied.json()["error"]["code"] == "UNAUTHENTICATED"
        forbidden = await http.post(
            "/tingping/devices/register", json=REGISTER, headers={"authorization": "Bearer jwt:usr_2"}
        )
        assert forbidden.status_code == 403
        ok = await http.post("/tingping/devices/register", json=REGISTER, headers={"authorization": "Bearer jwt:usr_1"})
        assert ok.status_code == 200 and ok.json() == {"status": "ok", "token": "dev_1"}
        assert len(await engine.storage.get_devices_by_user_id("usr_1")) == 1
        gone = await http.post(
            "/tingping/devices/unregister", json={"token": "dev_1"}, headers={"authorization": "Bearer jwt:usr_1"}
        )
        assert gone.json() == {"status": "ok"}
        assert await engine.storage.get_devices_by_user_id("usr_1") == []


async def test_async_hooks_and_mapping_identities(engine: TingPingEngine) -> None:
    async def hook(request: AuthRequest) -> dict[str, Any] | None:
        await asyncio.sleep(0)
        return {"user_id": "usr_1", "tenant_id": "t9"} if request.path == "/devices/register" else None

    async with client(create_app(engine, authenticate=hook)) as http:
        response = await http.post("/tingping/devices/register", json=REGISTER)
        assert response.status_code == 200
    [record] = await engine.storage.get_devices_by_user_id("usr_1")
    assert record.tenant_id == "t9"


async def test_validation_and_json_errors(engine: TingPingEngine) -> None:
    async with client(create_app(engine)) as http:
        bad = await http.post("/tingping/devices/register", json={"user_id": "u"})
        assert bad.status_code == 400 and bad.json()["error"]["code"] == "VALIDATION_ERROR"
        broken = await http.post("/tingping/devices/register", content=b"{nope")
        assert broken.status_code == 400 and broken.json()["error"]["code"] == "INVALID_JSON"
        huge = await http.post("/tingping/devices/register", content=b" " * 70_000)
        assert huge.status_code == 413 and huge.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"


async def test_unauthenticated_mode_warns_once(engine: TingPingEngine, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.WARNING, logger="tingping")
    async with client(create_app(engine)) as http:
        await http.post("/tingping/devices/register", json=REGISTER)
        await http.post("/tingping/devices/register", json=REGISTER)
    warnings = [r for r in caplog.records if "UNAUTHENTICATED" in r.getMessage()]
    assert len(warnings) == 1


async def test_signed_dispatch(engine: TingPingEngine) -> None:
    body = json.dumps({"id": "evt_1", "target": {"user_id": "u"}, "data": {"a": 1}}).encode()
    ts = str(time.time_ns() // 1_000_000)
    headers = {"x-api-key": "tp_key", "x-timestamp": ts, "x-signature": compute_signature("secret", ts, body)}
    async with client(create_app(engine)) as http:
        accepted = await http.post("/tingping/dispatch", content=body, headers=headers)
        assert accepted.status_code == 202 and accepted.json() == {"status": "accepted", "event_id": "evt_1"}
        again = await http.post("/tingping/dispatch", content=body, headers=headers)
        assert again.json()["status"] == "duplicate"
        unsigned = await http.post("/tingping/dispatch", content=body)
        assert unsigned.status_code == 401 and unsigned.json()["error"]["code"] == "MISSING_AUTH_HEADERS"


@pytest.mark.parametrize(
    ("method", "path", "status", "code"),
    [
        ("POST", "/tingping/health", 405, "METHOD_NOT_ALLOWED"),
        ("GET", "/tingping/dispatch", 405, "METHOD_NOT_ALLOWED"),
        ("DELETE", "/tingping/devices/register", 405, "METHOD_NOT_ALLOWED"),
        ("GET", "/tingping/ws", 426, "UPGRADE_REQUIRED"),
        ("GET", "/tingping/nope", 404, "NOT_FOUND"),
        ("POST", "/tingping/devices/nope", 404, "NOT_FOUND"),
    ],
)
async def test_protocol_envelopes_for_routing_errors(
    engine: TingPingEngine, method: str, path: str, status: int, code: str
) -> None:
    async with client(create_app(engine)) as http:
        response = await http.request(method, path)
    assert response.status_code == status
    assert response.json()["error"]["code"] == code
    if status == 405:
        assert response.headers["allow"] in ("GET", "POST")


async def test_head_on_get_routes_is_allowed(engine: TingPingEngine) -> None:
    async with client(create_app(engine)) as http:
        assert (await http.head("/tingping/health")).status_code == 200


async def test_router_mounts_under_a_custom_prefix_next_to_other_routes(engine: TingPingEngine) -> None:
    app = FastAPI()

    @app.get("/api/other")
    async def other() -> dict[str, str]:
        return {"hello": "world"}

    app.include_router(create_router(engine, prefix="/push/"))
    async with client(app) as http:
        assert (await http.get("/push/health")).json() == {"status": "ok"}
        assert (await http.get("/api/other")).json() == {"hello": "world"}
        assert (await http.get("/tingping/health")).status_code == 404


async def test_cors_preflight_for_browsers(engine: TingPingEngine) -> None:
    app = create_app(engine, cors_origins=["https://app.example.com"])
    async with client(app) as http:
        response = await http.options(
            "/tingping/devices/register",
            headers={
                "origin": "https://app.example.com",
                "access-control-request-method": "POST",
                "access-control-request-headers": "authorization,content-type",
            },
        )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "https://app.example.com"


async def test_unexpected_errors_become_500_envelopes(engine: TingPingEngine) -> None:
    def explode(_request: AuthRequest) -> None:
        raise RuntimeError("bug in the host's auth")

    async with client(create_app(engine, authenticate=explode)) as http:
        response = await http.post("/tingping/devices/register", json=REGISTER)
    assert response.status_code == 500 and response.json()["error"]["code"] == "INTERNAL_ERROR"


# -------------------------------------------------------------- WebSocket


async def _ws(url: str, path: str, **kwargs: Any) -> websockets.ClientConnection:
    return await websockets.connect(url.replace("http", "ws", 1) + path, **kwargs)


async def _close_code(conn: websockets.ClientConnection) -> int | None:
    with pytest.raises(websockets.ConnectionClosed):
        while True:
            await asyncio.wait_for(conn.recv(), 5)
    return conn.close_code


async def test_websocket_round_trip_with_header_auth() -> None:
    engine = TingPingEngine(InMemoryStorageAdapter())
    async with serve(create_app(engine, authenticate=bearer_auth)) as url:
        async with httpx.AsyncClient(base_url=url) as http:
            r = await http.post(
                "/tingping/devices/register", json=REGISTER, headers={"authorization": "Bearer jwt:usr_1"}
            )
            assert r.status_code == 200
        conn = await _ws(
            url, "/tingping/ws?user_id=usr_1&device_id=dev_1", additional_headers={"authorization": "Bearer jwt:usr_1"}
        )
        ready = json.loads(await conn.recv())
        assert ready["type"] == "READY" and ready["device_id"] == "dev_1"
        await conn.send('{"type":"PING"}')
        assert json.loads(await conn.recv()) == {"type": "PONG"}
        await engine.send(user_id="usr_1", title="Hi", body="there")
        frame = json.loads(await asyncio.wait_for(conn.recv(), 5))
        assert frame["type"] == "NOTIFICATION" and frame["notification"]["title"] == "Hi"
        await conn.send(json.dumps({"type": "ACK", "message_id": frame["message_id"]}))
        for _ in range(100):
            if (await engine.stats()).buffered_frames == 0:
                break
            await asyncio.sleep(0.01)
        assert (await engine.stats()).buffered_frames == 0
        await conn.send(b"\x00binary")
        assert json.loads(await conn.recv())["code"] == "INVALID_FRAME"
        await conn.close()
        for _ in range(100):
            if not engine.is_connected("dev_1"):
                break
            await asyncio.sleep(0.01)
        assert not engine.is_connected("dev_1")


@pytest.mark.parametrize(
    ("query", "headers", "code"),
    [
        ("user_id=usr_1&device_id=dev_1", {}, 4401),
        ("user_id=usr_1&device_id=dev_1&access_token=jwt:usr_2", {}, 4403),
        ("user_id=usr_1&access_token=jwt:usr_1", {}, 4400),
        ("user_id=usr_1&device_id=other&access_token=jwt:usr_1", {}, 4404),
    ],
)
async def test_websocket_rejections_use_close_codes(query: str, headers: dict[str, str], code: int) -> None:
    engine = TingPingEngine(InMemoryStorageAdapter())
    await engine.register_device(REGISTER, None)
    async with serve(create_app(engine, authenticate=bearer_auth)) as url:
        conn = await _ws(url, f"/tingping/ws?{query}", additional_headers=headers)
        assert await _close_code(conn) == code


async def test_shutdown_closes_sockets_with_1001() -> None:
    engine = TingPingEngine(InMemoryStorageAdapter())
    await engine.register_device(REGISTER, None)
    async with serve(create_app(engine)) as url:
        conn = await _ws(url, "/tingping/ws?user_id=usr_1&device_id=dev_1")
        assert json.loads(await conn.recv())["type"] == "READY"
        await engine.close()
        assert await _close_code(conn) == 1001
