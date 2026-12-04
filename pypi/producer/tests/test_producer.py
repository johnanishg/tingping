"""The thread-based TingPingProducer against scripted transports."""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from helpers import (
    API_KEY,
    API_SECRET,
    ENDPOINT,
    Call,
    Clock,
    ScriptedTransport,
    accepted,
    envelope,
    offline,
    status,
    wait_until,
)

from tingping_producer import (
    USER_AGENT,
    BackoffConfig,
    HttpResponse,
    OutboxQueue,
    OutboxRow,
    ProducerClosedError,
    TingPingProducer,
    backoff_delay,
    compute_signature,
    serialize_body,
)

FAST = BackoffConfig(initial_ms=10, multiplier=2, max_ms=40, jitter=0.2)

Factory = Callable[..., TingPingProducer]


@pytest.fixture
def make(tmp_path: Path) -> Iterator[Factory]:
    made: list[TingPingProducer] = []

    def factory(transport: Any, **options: Any) -> TingPingProducer:
        options.setdefault("sqlite_path", str(tmp_path / "outbox.db"))
        options.setdefault("random", lambda: 0.5)
        options.setdefault("backoff", FAST)
        producer = TingPingProducer(ENDPOINT, API_KEY, API_SECRET, transport=transport, **options)
        made.append(producer)
        return producer

    yield factory
    for producer in made:
        producer.close()


def test_persists_to_sqlite_before_any_network_io(make: Factory, tmp_path: Path) -> None:
    transport = ScriptedTransport([accepted])
    producer = make(transport, auto_start=False)
    event_id = producer.send(tenant_id="comp_99", title="New Sales Invoice", collapse_key="comp_99_sync")
    assert event_id.startswith("evt_") and len(event_id) == 30
    reader = OutboxQueue(str(tmp_path / "outbox.db"))
    row = reader.find(event_id)
    reader.close()
    assert row is not None and row.status == "pending" and row.attempts == 0
    assert json.loads(row.body)["options"] == {"collapse_key": "comp_99_sync"}
    assert transport.calls == []
    assert producer.stats().pending == 1


def test_signs_every_attempt_with_a_fresh_timestamp_over_the_stored_body(make: Factory) -> None:
    clock = Clock()
    transport = ScriptedTransport([status(503), accepted])
    producer = make(transport, now=clock, auto_start=False)
    producer.send(user_id="usr_101", title="Payment Received", body="₹45,000 settled", data={"amount": 45000})
    producer.start()
    wait_until(lambda: len(transport.calls) == 1)
    clock.advance(1_000)  # the retry is due 10 ms later on the injected clock, which only moves here
    wait_until(lambda: len(transport.calls) == 2)
    assert producer.flush(5)

    first, second = transport.calls
    assert first.body == second.body
    assert first.body.decode() == serialize_body(json.loads(first.body))
    for call in (first, second):
        assert call.url == ENDPOINT
        assert call.headers["X-API-Key"] == API_KEY
        assert call.headers["User-Agent"] == USER_AGENT
        assert call.headers["Content-Type"] == "application/json; charset=utf-8"
        assert call.headers["X-Signature"] == compute_signature(API_SECRET, call.headers["X-Timestamp"], call.body)
        assert call.timeout == 10.0
    assert int(second.headers["X-Timestamp"]) - int(first.headers["X-Timestamp"]) == 1_000
    assert "₹45,000".encode() in first.body  # UTF-8 on the wire, not \u escapes


def test_retries_while_offline_with_jittered_backoff_then_delivers_in_order(make: Factory) -> None:
    retries: list[tuple[str, str, int]] = []
    delivered: list[str] = []
    transport = ScriptedTransport([offline, offline, offline, accepted])
    producer = make(
        transport,
        random=lambda: 0.0,
        on_retry=lambda row, reason, delay: retries.append((row.event_id, reason, delay)),
        on_delivered=delivered.append,
    )
    ids = [producer.send(user_id="u", title=f"#{i}") for i in range(3)]
    assert producer.flush(5)
    assert delivered == ids
    assert transport.event_ids == [ids[0]] * 4 + ids[1:]
    assert [d for _, _, d in retries] == [backoff_delay(n, FAST, 0.0) for n in (1, 2, 3)] == [8, 16, 32]
    assert all(reason.startswith("network error: ") and "refused" in reason for _, reason, _ in retries)
    assert producer.stats().pending == 0


def test_honours_retry_after_when_it_is_longer_than_the_backoff(make: Factory) -> None:
    clock = Clock()
    retries: list[int] = []
    transport = ScriptedTransport([status(429, {"Retry-After": "5"}), status(503, {"retry-after": "1"})])
    producer = make(
        transport,
        now=clock,
        backoff=BackoffConfig(),
        on_retry=lambda _row, _reason, delay: retries.append(delay),
    )
    producer.send(user_id="u", title="x")
    wait_until(lambda: len(retries) == 1)
    assert retries == [5_000]  # Retry-After beats the 1 s backoff
    clock.advance(5_000)
    producer.wake()
    wait_until(lambda: len(retries) == 2)
    assert retries[1] == 2_000  # backoff beats a shorter Retry-After


def test_retry_after_is_capped_at_the_maximum_backoff(make: Factory) -> None:
    delays: list[int] = []
    transport = ScriptedTransport([status(503, {"Retry-After": "3600"})])
    producer = make(transport, on_retry=lambda _row, _reason, delay: delays.append(delay))
    producer.send(user_id="u", title="x")
    wait_until(lambda: len(delays) == 1)
    assert delays == [FAST.max_ms]


def test_dead_letters_permanent_failures_and_keeps_going(make: Factory) -> None:
    dead: list[tuple[OutboxRow, str]] = []
    delivered: list[str] = []
    transport = ScriptedTransport([status(400, text=envelope("VALIDATION_ERROR")), accepted])
    producer = make(
        transport, on_dead_letter=lambda row, reason: dead.append((row, reason)), on_delivered=delivered.append
    )
    bad = producer.send(user_id="u", title="bad")
    good = producer.send(user_id="u", title="good")
    assert producer.flush(5)
    assert delivered == [good]
    [(row, reason)] = dead
    assert (row.event_id, row.status, row.attempts, reason) == (bad, "dead", 1, "HTTP 400 VALIDATION_ERROR")
    [stored] = producer.dead_letters()
    assert stored.event_id == bad and stored.last_error == "HTTP 400 VALIDATION_ERROR"
    assert producer.stats().dead == 1


def test_redirects_and_non_envelope_errors_are_described_by_status(make: Factory) -> None:
    reasons: list[str] = []
    transport = ScriptedTransport([status(302, {"Location": "/elsewhere"}), status(404, text="<html>nope</html>")])
    producer = make(transport, on_dead_letter=lambda _row, reason: reasons.append(reason))
    producer.send(user_id="u", title="a")
    producer.send(user_id="u", title="b")
    wait_until(lambda: len(reasons) == 2)
    assert reasons == ["HTTP 302", "HTTP 404"]


def test_retries_401_instead_of_dead_lettering(make: Factory) -> None:
    transport = ScriptedTransport([status(401, text=envelope("INVALID_SIGNATURE")), accepted])
    reasons: list[str] = []
    producer = make(transport, on_retry=lambda _row, reason, _delay: reasons.append(reason))
    producer.send(user_id="u", title="x")
    assert producer.flush(5)
    assert reasons == ["HTTP 401 INVALID_SIGNATURE"]
    assert producer.stats().dead == 0


def test_dead_letters_after_max_attempts_and_requeues(make: Factory) -> None:
    replies = [status(503)]
    transport = ScriptedTransport([lambda call: replies[-1](call)])
    producer = make(transport, max_attempts=3)
    event_id = producer.send(user_id="u", title="x")
    wait_until(lambda: producer.stats().dead == 1)
    assert len(transport.calls) == 3
    [row] = producer.dead_letters()
    assert row.attempts == 3 and row.last_error == "HTTP 503"

    replies.append(accepted)
    assert producer.retry_dead_letters() == 1
    assert producer.flush(5)
    assert transport.event_ids[-1] == event_id
    assert producer.stats().dead == 0
    assert producer.purge_dead_letters() == 0


def test_survives_a_restart(make: Factory, tmp_path: Path) -> None:
    first = make(ScriptedTransport([accepted]), auto_start=False)
    ids = [first.send(user_id="u", title=str(i)) for i in range(3)]
    first.close()

    transport = ScriptedTransport([accepted])
    second = make(transport)
    assert second.flush(5)
    assert transport.event_ids == ids


def test_a_second_send_with_the_same_event_id_is_ignored(make: Factory) -> None:
    transport = ScriptedTransport([accepted])
    producer = make(transport, auto_start=False)
    assert producer.send(event_id="evt_fixed", user_id="u", title="one") == "evt_fixed"
    assert producer.send(event_id="evt_fixed", user_id="u", title="two") == "evt_fixed"
    assert producer.stats().pending == 1
    producer.start()
    assert producer.flush(5)
    assert json.loads(transport.calls[0].body)["notification"]["title"] == "one"


def test_wake_skips_the_backoff_wait(make: Factory) -> None:
    transport = ScriptedTransport([offline, accepted])
    producer = make(transport, backoff=BackoffConfig(initial_ms=60_000))
    producer.send(user_id="u", title="x")
    wait_until(lambda: len(transport.calls) == 1)
    assert not producer.flush(0.1)
    started = time.monotonic()
    producer.wake()
    assert producer.flush(5)
    assert time.monotonic() - started < 2


def test_flush_reports_false_when_the_outbox_cannot_drain(make: Factory) -> None:
    producer = make(ScriptedTransport([status(503)]))
    producer.send(user_id="u", title="x")
    assert producer.flush(0.2) is False
    assert producer.stats().pending == 1


def test_stop_pauses_and_start_resumes(make: Factory) -> None:
    transport = ScriptedTransport([accepted])
    producer = make(transport)
    producer.stop()
    producer.send(user_id="u", title="x")
    time.sleep(0.05)
    assert transport.calls == []
    producer.start()
    assert producer.flush(5)
    assert len(transport.calls) == 1


def test_validates_input_synchronously_and_refuses_work_after_close(make: Factory) -> None:
    producer = make(ScriptedTransport([accepted]), auto_start=False)
    with pytest.raises(ValueError, match="user_id, tenant_id or topic"):
        producer.send(title="x")
    with pytest.raises(ValueError, match="priority"):
        producer.send(user_id="u", title="x", priority="urgent")
    with pytest.raises(TypeError):
        producer.send(user_id="u", title="x", data={"when": object()})
    with pytest.raises(ValueError):
        producer.send(user_id="u", data={"ratio": float("nan")})
    with pytest.raises(TypeError):
        producer.send(user_id="u", title="x", colour="red")
    assert producer.stats().pending == 0
    producer.close()
    producer.close()  # idempotent
    with pytest.raises(ProducerClosedError):
        producer.send(user_id="u", title="x")
    with pytest.raises(ProducerClosedError):
        producer.start()
    producer.wake()  # a no-op after close
    assert producer.flush(0.01)


def test_callbacks_run_outside_the_lock_and_their_errors_do_not_stop_delivery(make: Factory) -> None:
    holder: list[TingPingProducer] = []
    seen: list[int] = []

    def on_delivered(_event_id: str) -> None:
        seen.append(holder[0].stats().pending)  # would deadlock if called under a non-reentrant lock elsewhere
        raise RuntimeError("callback bug")

    producer = make(ScriptedTransport([accepted]), on_delivered=on_delivered)
    holder.append(producer)
    producer.send(user_id="u", title="a")
    producer.send(user_id="u", title="b")
    assert producer.flush(5)
    assert len(seen) == 2


def test_close_with_flush_timeout_drains_first(make: Factory, tmp_path: Path) -> None:
    transport = ScriptedTransport([accepted])
    producer = make(transport)
    for i in range(5):
        producer.send(user_id="u", title=str(i))
    producer.close(flush_timeout=5)
    assert len(transport.calls) == 5
    reader = OutboxQueue(str(tmp_path / "outbox.db"))
    assert reader.pending_count() == 0
    reader.close()


def test_close_abandons_an_in_flight_request_and_keeps_the_row(make: Factory, tmp_path: Path) -> None:
    release = threading.Event()

    def hang(_call: Call) -> HttpResponse:
        release.wait(5)
        return accepted()

    transport = ScriptedTransport([hang])
    producer = make(transport)
    event_id = producer.send(user_id="u", title="x")
    wait_until(lambda: len(transport.calls) == 1)
    closer = threading.Thread(target=producer.close)
    closer.start()
    release.set()
    closer.join(5)
    reader = OutboxQueue(str(tmp_path / "outbox.db"))
    row = reader.find(event_id)
    reader.close()
    assert row is not None and row.status == "pending"  # the accepted reply arrived after close: resent next run


def test_context_manager_closes(make: Factory) -> None:
    with make(ScriptedTransport([accepted]), auto_start=False) as producer:
        producer.send(user_id="u", title="x")
    with pytest.raises(ProducerClosedError):
        producer.send(user_id="u", title="x")


def test_constructor_requires_credentials(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        TingPingProducer("", API_KEY, API_SECRET, sqlite_path=str(tmp_path / "o.db"))
    with pytest.raises(ValueError):
        TingPingProducer(ENDPOINT, API_KEY, "", sqlite_path=str(tmp_path / "o.db"))


def test_serialize_body_escapes_lone_surrogates_like_json_stringify() -> None:
    text = serialize_body({"a": "x\ud800y", "b": "😀", "c": 1.5, "d": None})
    assert text == '{"a":"x\\ud800y","b":"😀","c":1.5,"d":null}'
    text.encode("utf-8")  # always encodable
    assert json.loads(text)["a"] == "x\ud800y"
