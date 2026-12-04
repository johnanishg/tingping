"""Cross-language interop: every Python component against its Node counterpart.

    Python producer  ->  Node server   ->  WebSocket device (Python)
    Node producer    ->  Python server ->  WebSocket device (Python)
    Node client      <-  Python server  (register, connect, notifications, ACK, unregister)
    one SQLite outbox file written by either producer and drained by the other

Needs node on PATH and the npm packages built (`npm ci && npm run build` in npm/).
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from support import NodeProcess, next_frame, serve, ws_frames
from tingping_core import AuthRequest, ClientIdentity, InMemoryStorageAdapter, TingPingEngine, create_app
from tingping_producer import AsyncTingPingProducer, TingPingProducer

UNICODE = "Нова фактура 🧾 ₹1,23,456.78 — “quoted” \\ /  "


# ---------------------------------------------------------------- Python producer -> Node server


async def test_python_producer_to_node_server(tmp_path: Path) -> None:
    server = await NodeProcess.start("server.mjs", env={"TP_PRODUCER_SECRETS": json.dumps({"tp_py": "py-secret"})})
    try:
        url = (await server.expect("listening"))["url"]
        async with httpx.AsyncClient(base_url=url) as http:
            registered = await http.post(
                "/tingping/devices/register",
                json={"user_id": "usr_1", "tenant_id": "comp_99", "platform": "android", "token": "dev_1"},
            )
            assert registered.status_code == 200, registered.text
        conn = await ws_frames(url, "/tingping/ws?user_id=usr_1&device_id=dev_1")
        assert (await next_frame(conn, "READY"))["device_id"] == "dev_1"

        producer = AsyncTingPingProducer(
            url + "/tingping/dispatch", "tp_py", "py-secret", sqlite_path=str(tmp_path / "outbox.db")
        )
        first = producer.send(tenant_id="comp_99", title="From Python", body=UNICODE, data={"n": 1, "f": 0.1})
        burst = [
            producer.send(user_id="usr_1", title=f"Burst {i}", collapse_key="sync", collapse_window_ms=300)
            for i in range(4)
        ]
        assert await producer.flush(10)
        await producer.close()

        frame = await next_frame(conn, "NOTIFICATION")
        assert frame["event_id"] == first
        assert frame["notification"]["body"] == UNICODE
        assert frame["data"] == {"n": 1, "f": 0.1}
        await conn.send(json.dumps({"type": "ACK", "message_id": frame["message_id"]}))

        collapsed = await next_frame(conn, "NOTIFICATION")
        assert collapsed["collapsed_count"] == 4
        assert collapsed["event_id"] in burst
        await conn.send(json.dumps({"type": "ACK", "message_id": collapsed["message_id"]}))

        accepted = [m["event_id"] for m in server.messages if m["event"] == "accepted"]
        while len(accepted) < 5:
            accepted.append((await server.expect("accepted"))["event_id"])
        assert accepted == [first, *burst]
        await conn.close()
    finally:
        assert await server.stop() == 0


# ---------------------------------------------------------------- Node producer -> Python server


async def test_node_producer_to_python_server(tmp_path: Path) -> None:
    engine = TingPingEngine(InMemoryStorageAdapter(), producer_secrets={"tp_node": "node-secret"})
    await engine.register_device({"user_id": "usr_2", "platform": "web", "token": "dev_2", "topics": ["news"]}, None)
    async with serve(create_app(engine)) as url:
        conn = await ws_frames(url, "/tingping/ws?user_id=usr_2&device_id=dev_2")
        await next_frame(conn, "READY")
        inputs = [
            {"userId": "usr_2", "title": "From Node", "body": UNICODE, "data": {"big": 12345678901234567000}},
            {"topic": "news", "data": {"kind": "data-only"}},
            {"userId": "usr_2", "title": "bad", "ttlSeconds": -1},
            {"userId": "usr_2", "title": "Last", "clickAction": "/inbox", "priority": "high"},
        ]
        producer = await NodeProcess.start(
            "producer.mjs",
            url + "/tingping/dispatch",
            "tp_node",
            "node-secret",
            str(tmp_path / "node-outbox.db"),
            json.dumps(inputs),
        )
        ids = (await producer.expect("sent"))["ids"]
        flushed = await producer.expect("flushed")
        assert flushed["ok"] is True and flushed["stats"] == {"pending": 0, "dead": 1}
        [dead] = [m for m in producer.messages if m["event"] == "dead"]
        assert dead == {"event": "dead", "event_id": ids[2], "reason": "HTTP 400 VALIDATION_ERROR"}
        assert await producer.stop() == 0

        frames = [await next_frame(conn, "NOTIFICATION") for _ in range(3)]
        assert [f["event_id"] for f in frames] == [ids[0], ids[1], ids[3]]
        assert frames[0]["notification"]["body"] == UNICODE
        assert frames[0]["data"] == {"big": 12345678901234567000}
        assert frames[1]["notification"] is None and frames[1]["data"] == {"kind": "data-only"}
        assert frames[2]["notification"]["click_action"] == "/inbox"
        await conn.close()
    await engine.close()


# ---------------------------------------------------------------- Node client <-> Python server


def bearer(request: AuthRequest) -> ClientIdentity | None:
    token = request.headers.get("authorization", "").removeprefix("Bearer ") or request.query.get("access_token", "")
    return ClientIdentity(token.removeprefix("jwt:")) if token.startswith("jwt:") else None


@pytest.mark.parametrize("socket_auth", ["header", "query"])
async def test_node_client_against_python_server(socket_auth: str) -> None:
    engine = TingPingEngine(InMemoryStorageAdapter())
    connected: list[dict[str, Any]] = []
    engine.on("connected", connected.append)
    async with serve(create_app(engine, authenticate=bearer)) as url:
        client = await NodeProcess.start("client.mjs", url + "/tingping", "usr_7", "dev_7", "jwt:usr_7", socket_auth)
        try:
            assert (await client.expect("ready"))["device_id"] == "dev_7"
            [device] = await engine.storage.get_devices_by_user_id("usr_7")
            assert (device.platform, device.topics) == ("android", ["interop"])
            assert connected == [{"user_id": "usr_7", "device_id": "dev_7"}]

            await engine.send(user_id="usr_7", title="Hello Node", body=UNICODE, data={"route": "/x"})
            await engine.send(topic="interop", data={"silent": True})
            first = (await client.expect("notification"))["frame"]
            second = (await client.expect("notification"))["frame"]
            assert first["notification"]["title"] == "Hello Node" and first["notification"]["body"] == UNICODE
            assert second["data"] == {"silent": True}

            for _ in range(200):  # the client ACKs every frame, which empties the store-and-forward buffer
                if (await engine.stats()).buffered_frames == 0:
                    break
                await asyncio.sleep(0.02)
            assert (await engine.stats()).buffered_frames == 0
        finally:
            assert await client.stop() == 0
        assert await engine.storage.get_devices_by_user_id("usr_7") == []  # unregistered on the way out
        errors = [m for m in client.messages if m["event"] == "error"]
        assert errors == []
    await engine.close()


async def test_node_client_is_rejected_without_valid_credentials() -> None:
    engine = TingPingEngine(InMemoryStorageAdapter())
    async with serve(create_app(engine, authenticate=bearer)) as url:
        client = await NodeProcess.start("client.mjs", url + "/tingping", "usr_7", "dev_7", "not-a-jwt", "header")
        try:
            status = await client.expect("error")
            assert status["code"] == "UNAUTHENTICATED"
            assert await engine.storage.get_devices_by_user_id("usr_7") == []
        finally:
            client.process.stdin.close()  # type: ignore[union-attr]
            await asyncio.wait_for(client.process.wait(), 10)
    await engine.close()


# ---------------------------------------------------------------- one outbox file, two runtimes (PROTOCOL.md §10)


async def test_an_outbox_written_by_python_is_drained_by_node(tmp_path: Path) -> None:
    outbox = str(tmp_path / "shared.db")
    writer = TingPingProducer("http://127.0.0.1:9/unused", "tp_shared", "shared", sqlite_path=outbox, auto_start=False)
    ids = [writer.send(user_id="usr_3", title=f"py #{i}", data={"i": i}) for i in range(3)]
    writer.close()

    engine = TingPingEngine(InMemoryStorageAdapter(), producer_secrets={"tp_shared": "shared"})
    accepted: list[str] = []
    engine.on("accepted", lambda e: accepted.append(e["event_id"]))
    async with serve(create_app(engine)) as url:
        node = await NodeProcess.start("producer.mjs", url + "/tingping/dispatch", "tp_shared", "shared", outbox, "[]")
        assert (await node.expect("sent"))["ids"] == []
        flushed = await node.expect("flushed")
        assert flushed["ok"] is True and flushed["stats"] == {"pending": 0, "dead": 0}
        assert await node.stop() == 0
    assert accepted == ids
    await engine.close()


async def test_an_outbox_written_by_node_is_drained_by_python(tmp_path: Path) -> None:
    outbox = str(tmp_path / "shared.db")
    inputs = [{"userId": "usr_4", "title": f"node #{i}", "body": UNICODE} for i in range(3)]
    node = await NodeProcess.start(
        "producer.mjs",
        "http://127.0.0.1:9/unused",
        "tp_shared",
        "shared",
        outbox,
        json.dumps(inputs),
        env={"TP_ENQUEUE_ONLY": "1"},
    )
    ids = (await node.expect("sent"))["ids"]
    assert await node.stop() == 0

    engine = TingPingEngine(InMemoryStorageAdapter(), producer_secrets={"tp_shared": "shared"})
    accepted: list[str] = []
    engine.on("accepted", lambda e: accepted.append(e["event_id"]))
    async with serve(create_app(engine)) as url:
        producer = AsyncTingPingProducer(url + "/tingping/dispatch", "tp_shared", "shared", sqlite_path=outbox)
        assert await producer.flush(10)
        await producer.close()
    assert accepted == ids
    await engine.close()
