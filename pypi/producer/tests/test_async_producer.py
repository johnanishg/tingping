"""AsyncTingPingProducer against scripted async transports."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

import pytest
from helpers import (
    API_KEY,
    API_SECRET,
    ENDPOINT,
    AsyncScriptedTransport,
    accepted,
    async_wait_until,
    envelope,
    offline,
    status,
)

from tingping_producer import (
    AsyncTingPingProducer,
    BackoffConfig,
    HttpResponse,
    OutboxQueue,
    ProducerClosedError,
    backoff_delay,
    compute_signature,
)

FAST = BackoffConfig(initial_ms=10, multiplier=2, max_ms=40, jitter=0.2)

Factory = Callable[..., AsyncTingPingProducer]


@pytest.fixture
async def make(tmp_path: Path) -> AsyncIterator[Factory]:
    made: list[AsyncTingPingProducer] = []

    def factory(transport: Any, **options: Any) -> AsyncTingPingProducer:
        options.setdefault("sqlite_path", str(tmp_path / "outbox.db"))
        options.setdefault("random", lambda: 0.5)
        options.setdefault("backoff", FAST)
        producer = AsyncTingPingProducer(ENDPOINT, API_KEY, API_SECRET, transport=transport, **options)
        made.append(producer)
        return producer

    yield factory
    for producer in made:
        await producer.close()


async def test_send_is_durable_on_return_and_delivers_in_order(make: Factory, tmp_path: Path) -> None:
    transport = AsyncScriptedTransport([accepted])
    delivered: list[str] = []
    producer = make(transport, on_delivered=delivered.append)
    ids = [producer.send(tenant_id="comp_99", title=f"#{i}") for i in range(3)]
    reader = OutboxQueue(str(tmp_path / "outbox.db"))
    assert reader.pending_count() == 3  # before the loop ran anything
    reader.close()
    assert transport.calls == []
    assert await producer.flush(5)
    assert delivered == ids == transport.event_ids
    for call in transport.calls:
        assert call.headers["X-Signature"] == compute_signature(API_SECRET, call.headers["X-Timestamp"], call.body)


async def test_retries_with_backoff_timers(make: Factory) -> None:
    retries: list[tuple[str, int]] = []
    transport = AsyncScriptedTransport([offline, status(503, text=envelope("SERVICE_UNAVAILABLE")), accepted])
    producer = make(transport, random=lambda: 1.0, on_retry=lambda _row, reason, delay: retries.append((reason, delay)))
    producer.send(user_id="u", title="x")
    assert await producer.flush(5)
    assert retries == [
        ("network error: [Errno 111] Connection refused", backoff_delay(1, FAST, 1.0)),
        ("HTTP 503 SERVICE_UNAVAILABLE", backoff_delay(2, FAST, 1.0)),
    ]


async def test_events_left_from_a_previous_run_start_moving_on_construction(make: Factory, tmp_path: Path) -> None:
    queue = OutboxQueue(str(tmp_path / "outbox.db"))
    queue.enqueue("evt_left_over", json.dumps({"id": "evt_left_over", "target": {"user_id": "u"}, "data": {"a": 1}}), 1)
    queue.close()
    transport = AsyncScriptedTransport([accepted])
    make(transport)
    await async_wait_until(lambda: len(transport.calls) == 1)
    assert transport.event_ids == ["evt_left_over"]


def test_a_producer_created_outside_the_loop_starts_inside_it(tmp_path: Path) -> None:
    transport = AsyncScriptedTransport([accepted])
    producer = AsyncTingPingProducer(
        ENDPOINT, API_KEY, API_SECRET, transport=transport, sqlite_path=str(tmp_path / "o.db")
    )
    event_id = producer.send(user_id="u", title="queued before the loop")

    async def main() -> None:
        assert await producer.flush(5)
        await producer.close()

    asyncio.run(main())
    assert transport.event_ids == [event_id]


async def test_a_send_right_after_flush_resolves_is_still_delivered(make: Factory) -> None:
    transport = AsyncScriptedTransport([accepted])
    producer = make(transport)
    producer.send(user_id="u", title="one")
    assert await producer.flush(5)
    producer.send(user_id="u", title="two")  # no flush: the pump must notice on its own
    await async_wait_until(lambda: len(transport.calls) == 2)


async def test_dead_letters_and_max_attempts(make: Factory) -> None:
    dead: list[str] = []
    transport = AsyncScriptedTransport([status(422), status(500), status(500), accepted])
    producer = make(transport, max_attempts=2, on_dead_letter=lambda _row, reason: dead.append(reason))
    first = producer.send(user_id="u", title="rejected")
    second = producer.send(user_id="u", title="gives up")
    await async_wait_until(lambda: len(dead) == 2)
    assert dead == ["HTTP 422", "HTTP 500"]
    assert [r.event_id for r in producer.dead_letters()] == [first, second]
    assert producer.stats().dead == 2 and producer.stats().pending == 0
    assert producer.retry_dead_letters() == 2
    assert await producer.flush(5)
    assert producer.purge_dead_letters() == 0


async def test_flush_times_out_and_wake_skips_the_wait(make: Factory) -> None:
    transport = AsyncScriptedTransport([offline, accepted])
    producer = make(transport, backoff=BackoffConfig(initial_ms=60_000))
    producer.send(user_id="u", title="x")
    assert await producer.flush(0.1) is False
    assert len(transport.calls) == 1
    producer.wake()
    assert await producer.flush(5)
    assert len(transport.calls) == 2


async def test_stop_and_start(make: Factory) -> None:
    transport = AsyncScriptedTransport([accepted])
    producer = make(transport, auto_start=False)
    producer.send(user_id="u", title="x")
    await asyncio.sleep(0.02)
    assert transport.calls == []
    producer.start()
    assert await producer.flush(5)
    producer.stop()
    producer.send(user_id="u", title="y")
    await asyncio.sleep(0.02)
    assert len(transport.calls) == 1
    producer.start()
    assert await producer.flush(5)


async def test_hung_requests_time_out_and_are_retried(make: Factory) -> None:
    reasons: list[str] = []
    calls: list[int] = []

    async def transport(url: str, headers: Any, body: bytes, timeout: float) -> HttpResponse:
        calls.append(1)
        if len(calls) == 1:
            await asyncio.sleep(30)  # the first attempt hangs
        return accepted()

    producer = make(transport, request_timeout_ms=50, on_retry=lambda _row, reason, _d: reasons.append(reason))
    producer.send(user_id="u", title="x")
    assert await producer.flush(5)
    assert reasons == ["timed out after 50 ms"]


async def test_close_aborts_the_in_flight_attempt_and_keeps_the_row(make: Factory, tmp_path: Path) -> None:
    started = asyncio.Event()

    async def hang(url: str, headers: Any, body: bytes, timeout: float) -> HttpResponse:
        started.set()
        await asyncio.sleep(30)
        return accepted()

    producer = make(hang)
    event_id = producer.send(user_id="u", title="x")
    await asyncio.wait_for(started.wait(), 5)
    await asyncio.wait_for(producer.close(), 5)
    reader = OutboxQueue(str(tmp_path / "outbox.db"))
    row = reader.find(event_id)
    reader.close()
    assert row is not None and row.status == "pending" and row.attempts == 0
    with pytest.raises(ProducerClosedError):
        producer.send(user_id="u", title="x")
    with pytest.raises(ProducerClosedError):
        producer.start()
    assert await producer.flush(1)


async def test_close_with_flush_timeout_and_async_context_manager(make: Factory) -> None:
    transport = AsyncScriptedTransport([accepted])
    async with make(transport) as producer:
        producer.send(user_id="u", title="a")
        producer.send(user_id="u", title="b")
        await producer.close(flush_timeout=5)
    assert len(transport.calls) == 2


async def test_validation_errors_raise_from_send(make: Factory) -> None:
    producer = make(AsyncScriptedTransport([accepted]), auto_start=False)
    with pytest.raises(ValueError):
        producer.send(user_id="u")
    with pytest.raises(ValueError):
        producer.send(user_id="u", body="no title", data={"a": 1})
    assert producer.stats().pending == 0


async def test_callback_errors_do_not_stop_delivery(make: Factory) -> None:
    def explode(_event_id: str) -> None:
        raise RuntimeError("callback bug")

    transport = AsyncScriptedTransport([accepted])
    producer = make(transport, on_delivered=explode)
    producer.send(user_id="u", title="a")
    producer.send(user_id="u", title="b")
    assert await producer.flush(5)
    assert len(transport.calls) == 2
