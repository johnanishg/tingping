"""tingping-producer → tingping-core over real HTTP, with a device on a real WebSocket."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest

pytest.importorskip("tingping_core")
pytest.importorskip("uvicorn")
websockets = pytest.importorskip("websockets")

from tingping_core import InMemoryStorageAdapter, TingPingEngine, create_router  # noqa: E402
from uvicorn_server import free_port, serve  # noqa: E402

from tingping_producer import AsyncTingPingProducer, BackoffConfig, TingPingProducer  # noqa: E402

FAST = BackoffConfig(initial_ms=50, multiplier=2, max_ms=200, jitter=0.2)
DEVICE = {"user_id": "usr_101", "tenant_id": "comp_99", "platform": "android", "token": "dev_1"}


@pytest.fixture
async def engine() -> AsyncIterator[TingPingEngine]:
    e = TingPingEngine(InMemoryStorageAdapter(), producer_secrets={"tp_live_agent": "s3cret"})
    await e.register_device(DEVICE, None)
    yield e
    await e.close()


def app_for(engine: TingPingEngine) -> Any:
    from fastapi import FastAPI

    app = FastAPI()
    app.include_router(create_router(engine))
    return app


async def connect(url: str) -> Any:
    conn = await websockets.connect(url.replace("http", "ws", 1) + "/tingping/ws?user_id=usr_101&device_id=dev_1")
    ready = json.loads(await asyncio.wait_for(conn.recv(), 5))
    assert ready["type"] == "READY"
    return conn


async def next_notification(conn: Any) -> dict[str, Any]:
    while True:
        frame = json.loads(await asyncio.wait_for(conn.recv(), 5))
        if frame["type"] == "NOTIFICATION":
            await conn.send(json.dumps({"type": "ACK", "message_id": frame["message_id"]}))
            return dict(frame)


async def test_sync_producer_delivers_signed_events_to_a_connected_device(
    engine: TingPingEngine, tmp_path: Path
) -> None:
    async with serve(app_for(engine)) as url:
        conn = await connect(url)
        producer = TingPingProducer(
            url + "/tingping/dispatch", "tp_live_agent", "s3cret", sqlite_path=str(tmp_path / "outbox.db")
        )
        event_id = producer.send(
            tenant_id="comp_99",
            title="New Sales Invoice",
            body="Voucher #1042 synced from local agent",
            data={"route": "/vouchers/1042"},
        )
        # flush() blocks its thread; the server runs on this event loop, so wait elsewhere.
        assert await asyncio.to_thread(producer.flush, 10)
        frame = await next_notification(conn)
        assert frame["notification"]["title"] == "New Sales Invoice"
        assert frame["notification"]["body"] == "Voucher #1042 synced from local agent"
        assert frame["data"] == {"route": "/vouchers/1042"}
        assert frame["event_id"] == event_id
        await asyncio.to_thread(producer.close)
        await conn.close()


async def test_async_producer_queues_through_an_outage_and_delivers_in_order(
    engine: TingPingEngine, tmp_path: Path
) -> None:
    port = free_port()
    retries: list[str] = []
    accepted: list[str] = []
    engine.on("accepted", lambda e: accepted.append(e["event_id"]))
    producer = AsyncTingPingProducer(
        f"http://127.0.0.1:{port}/tingping/dispatch",
        "tp_live_agent",
        "s3cret",
        sqlite_path=str(tmp_path / "outbox.db"),
        backoff=FAST,
        request_timeout_ms=2_000,
        on_retry=lambda _row, reason, _delay: retries.append(reason),
    )
    ids = [producer.send(user_id="usr_101", title=f"Receipt #{i}", data={"n": i}) for i in range(3)]
    for _ in range(500):
        if retries:
            break
        await asyncio.sleep(0.01)
    assert retries and retries[0].startswith("network error")
    assert producer.stats().pending == 3

    async with serve(app_for(engine), port) as url:
        assert await producer.flush(10)
        assert accepted == ids
        await engine.idle()
        conn = await connect(url)  # the device was offline: store-and-forward replays in order
        frames = [await next_notification(conn) for _ in ids]
        assert [f["event_id"] for f in frames] == ids
        assert [f["data"]["n"] for f in frames] == [0, 1, 2]
        await conn.close()
    await producer.close()


async def test_rejected_events_are_dead_lettered_and_bad_credentials_retried(
    engine: TingPingEngine, tmp_path: Path
) -> None:
    async with serve(app_for(engine)) as url:
        dead: list[str] = []
        delivered: list[str] = []
        producer = AsyncTingPingProducer(
            url + "/tingping/dispatch",
            "tp_live_agent",
            "s3cret",
            sqlite_path=str(tmp_path / "outbox.db"),
            on_dead_letter=lambda _row, reason: dead.append(reason),
            on_delivered=delivered.append,
        )
        producer.send(user_id="usr_101", title="bad", ttl_seconds=-1)
        good = producer.send(user_id="usr_101", title="good")
        assert await producer.flush(10)
        assert dead == ["HTTP 400 VALIDATION_ERROR"]
        assert delivered == [good]
        assert producer.stats().dead == 1
        await producer.close()

        retries: list[str] = []
        wrong = AsyncTingPingProducer(
            url + "/tingping/dispatch",
            "tp_live_agent",
            "not-the-secret",
            sqlite_path=str(tmp_path / "other.db"),
            backoff=FAST,
            on_retry=lambda _row, reason, _delay: retries.append(reason),
        )
        wrong.send(user_id="usr_101", title="x")
        assert await wrong.flush(0.5) is False
        assert retries and set(retries) == {"HTTP 401 INVALID_SIGNATURE"}
        assert wrong.stats().dead == 0
        await wrong.close()
