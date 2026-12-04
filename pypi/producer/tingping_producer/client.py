"""Offline-first producers: every ``send()`` is written to a local SQLite outbox
before any network I/O, then delivered strictly in order with HMAC signing and
jittered backoff (PROTOCOL.md §3.1, §4.5, §7.4, §10).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import random as _random
import re
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, replace
from types import TracebackType
from typing import Any, Literal

from .backoff import PRODUCER_BACKOFF, BackoffConfig, backoff_delay, parse_retry_after
from .queue import OutboxQueue, OutboxRow
from .send_input import build_dispatch_body
from .signer import sign_request
from .ulid import new_event_id

PRODUCER_VERSION = "0.1.0"
USER_AGENT = f"tingping-producer-python/{PRODUCER_VERSION}"

ResponseAction = Literal["delivered", "retry", "dead"]


def classify_status(status: int) -> ResponseAction:
    """What to do with a dispatch response (PROTOCOL.md §4.5)."""
    if 200 <= status < 300:
        return "delivered"
    if status in (401, 408, 425, 429) or status >= 500:
        return "retry"
    return "dead"


@dataclass(frozen=True)
class HttpResponse:
    status: int
    headers: Mapping[str, str]
    text: str


#: ``(url, headers, body, timeout_seconds) -> HttpResponse``. Raise for network errors.
Transport = Callable[[str, Mapping[str, str], bytes, float], HttpResponse]
AsyncTransport = Callable[[str, Mapping[str, str], bytes, float], Awaitable[HttpResponse]]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None  # a redirected POST would lose its body and signature


_opener = urllib.request.build_opener(_NoRedirect)


def urllib_transport(url: str, headers: Mapping[str, str], body: bytes, timeout: float) -> HttpResponse:
    """The default transport: the standard library, no dependencies."""
    request = urllib.request.Request(url, data=body, headers=dict(headers), method="POST")
    try:
        with _opener.open(request, timeout=timeout) as response:
            return HttpResponse(response.status, dict(response.headers), response.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as error:
        with error:  # non-2xx statuses (and unfollowed redirects) are responses, not failures
            text = error.read().decode("utf-8", "replace")
            return HttpResponse(error.code, dict(error.headers or {}), text)


class ProducerClosedError(RuntimeError):
    def __init__(self) -> None:
        super().__init__("the producer has been closed")


@dataclass(frozen=True)
class ProducerStats:
    pending: int
    dead: int


@dataclass(frozen=True)
class _Outcome:
    action: ResponseAction
    reason: str
    retry_after_ms: int | None = None


def _describe_error(text: str) -> str:
    try:
        code = json.loads(text)["error"]["code"]
    except (ValueError, KeyError, TypeError):
        return ""
    return f" {code}" if isinstance(code, str) else ""


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def serialize_body(body: Mapping[str, Any]) -> str:
    """Compact JSON for the outbox and the wire.

    Raises ``TypeError`` for values JSON cannot represent and ``ValueError`` for NaN and
    infinities, so a bad payload fails in ``send()`` instead of becoming a dead letter.
    Lone surrogates are written as ``\\uXXXX`` escapes (as ``JSON.stringify`` does) so the
    body is always valid UTF-8.
    """
    text = json.dumps(body, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    return _LONE_SURROGATE.sub(lambda m: f"\\u{ord(m.group()):04x}", text)


class _ProducerCore:
    """State and bookkeeping shared by the thread and asyncio producers."""

    def __init__(
        self,
        endpoint: str,
        api_key: str,
        api_secret: str,
        *,
        sqlite_path: str,
        request_timeout_ms: int,
        backoff: BackoffConfig | None,
        max_attempts: int,
        on_delivered: Callable[[str], None] | None,
        on_dead_letter: Callable[[OutboxRow, str], None] | None,
        on_retry: Callable[[OutboxRow, str, int], None] | None,
        now: Callable[[], int] | None,
        random: Callable[[], float] | None,
    ) -> None:
        if not endpoint or not api_key or not api_secret:
            raise ValueError("endpoint, api_key and api_secret are required")
        self.endpoint = endpoint
        self._api_key = api_key
        self._api_secret = api_secret
        self._queue = OutboxQueue(sqlite_path)
        self._timeout_s = request_timeout_ms / 1000
        self._backoff = backoff or PRODUCER_BACKOFF
        self._max_attempts = max_attempts
        self._on_delivered = on_delivered
        self._on_dead_letter = on_dead_letter
        self._on_retry = on_retry
        self._now = now or _now_ms
        self._random = random or _random.random
        self._closed = False

    def _enqueue(self, kwargs: dict[str, Any]) -> str:
        if self._closed:
            raise ProducerClosedError()
        body = build_dispatch_body(lambda: new_event_id(self._now()), **kwargs)
        event_id: str = body["id"]
        self._queue.enqueue(event_id, serialize_body(body), self._now())
        return event_id

    def _request(self, row: OutboxRow) -> tuple[dict[str, str], bytes]:
        headers = {
            "Content-Type": "application/json; charset=utf-8",
            "User-Agent": USER_AGENT,
            **sign_request(self._api_key, self._api_secret, row.body, self._now()),
        }
        return headers, row.body.encode("utf-8")

    def _outcome(self, response: HttpResponse) -> _Outcome:
        retry_after = None
        for key, value in response.headers.items():
            if key.lower() == "retry-after":
                retry_after = parse_retry_after(value, self._now())
        return _Outcome(
            classify_status(response.status), f"HTTP {response.status}{_describe_error(response.text)}", retry_after
        )

    def _record(self, row: OutboxRow, outcome: _Outcome) -> Callable[[], None] | None:
        """Updates the outbox; returns the user callback to run outside any lock."""
        if outcome.action == "delivered":
            self._queue.mark_sent(row.seq)
            delivered = self._on_delivered
            return None if delivered is None else (lambda: delivered(row.event_id))
        attempts = row.attempts + 1
        if outcome.action == "dead" or (self._max_attempts > 0 and attempts >= self._max_attempts):
            self._queue.mark_dead(row.seq, attempts, outcome.reason)
            dead = self._on_dead_letter
            dead_row = replace(row, attempts=attempts, status="dead", last_error=outcome.reason)
            return None if dead is None else (lambda: dead(dead_row, outcome.reason))
        delay = backoff_delay(attempts, self._backoff, self._random())
        if outcome.retry_after_ms is not None:
            delay = min(self._backoff.max_ms, max(delay, outcome.retry_after_ms))
        self._queue.mark_retry(row.seq, attempts, self._now() + delay, outcome.reason)
        retry = self._on_retry
        retry_row = replace(row, attempts=attempts, last_error=outcome.reason)
        return None if retry is None else (lambda: retry(retry_row, outcome.reason, delay))

    @staticmethod
    def _run_callback(callback: Callable[[], None] | None) -> None:
        if callback is not None:
            with contextlib.suppress(Exception):  # a user callback must not kill delivery
                callback()


class TingPingProducer(_ProducerCore):
    """Thread-based producer for scripts, workers and sync web apps.

        producer = TingPingProducer("https://api.example.com/tingping/dispatch", "tp_live_key", "secret")
        producer.send(tenant_id="comp_99", title="New invoice", collapse_key="comp_99_sync")

    ``send()`` returns once the event is on disk; a daemon thread delivers it.
    """

    def __init__(
        self,
        endpoint: str,
        api_key: str,
        api_secret: str,
        *,
        sqlite_path: str = "tingping_outbox.db",
        request_timeout_ms: int = 10_000,
        backoff: BackoffConfig | None = None,
        max_attempts: int = 0,
        auto_start: bool = True,
        transport: Transport | None = None,
        on_delivered: Callable[[str], None] | None = None,
        on_dead_letter: Callable[[OutboxRow, str], None] | None = None,
        on_retry: Callable[[OutboxRow, str, int], None] | None = None,
        now: Callable[[], int] | None = None,
        random: Callable[[], float] | None = None,
    ) -> None:
        super().__init__(
            endpoint,
            api_key,
            api_secret,
            sqlite_path=sqlite_path,
            request_timeout_ms=request_timeout_ms,
            backoff=backoff,
            max_attempts=max_attempts,
            on_delivered=on_delivered,
            on_dead_letter=on_dead_letter,
            on_retry=on_retry,
            now=now,
            random=random,
        )
        self._transport = transport or urllib_transport
        self._cond = threading.Condition(threading.RLock())
        self._running = False
        self._thread: threading.Thread | None = None
        if auto_start:
            self.start()

    def send(self, **kwargs: Any) -> str:
        """Persists an event and returns its event id (``evt_<ULID>`` unless ``event_id=`` is given)."""
        with self._cond:
            event_id = self._enqueue(kwargs)
            self._cond.notify_all()
        return event_id

    def start(self) -> None:
        with self._cond:
            if self._closed:
                raise ProducerClosedError()
            self._running = True
            if self._thread is None:
                self._thread = threading.Thread(target=self._worker, name="tingping-producer", daemon=True)
                self._thread.start()
            self._cond.notify_all()

    def stop(self) -> None:
        """Pauses delivery; queued events stay on disk."""
        with self._cond:
            self._running = False
            self._cond.notify_all()

    def wake(self) -> None:
        """Skips the current backoff wait (e.g. the network is back)."""
        with self._cond:
            if self._closed:
                return
            self._queue.retry_now(self._now())
            self._cond.notify_all()

    def stats(self) -> ProducerStats:
        with self._cond:
            return ProducerStats(self._queue.pending_count(), self._queue.dead_count())

    def dead_letters(self, limit: int = 100) -> list[OutboxRow]:
        with self._cond:
            return self._queue.dead_letters(limit)

    def retry_dead_letters(self) -> int:
        with self._cond:
            count = self._queue.requeue_dead(self._now())
            self._cond.notify_all()
            return count

    def purge_dead_letters(self) -> int:
        with self._cond:
            return self._queue.purge_dead()

    def flush(self, timeout: float = 30.0) -> bool:
        """Blocks until no pending events remain. False when ``timeout`` seconds pass first."""
        with self._cond:
            self._cond.notify_all()
            return self._cond.wait_for(lambda: self._closed or self._queue.pending_count() == 0, timeout)

    def close(self, flush_timeout: float = 0.0) -> None:
        """Stops the worker and closes the outbox. Pending events stay on disk for the next run."""
        if flush_timeout > 0 and not self._closed:
            self.flush(flush_timeout)
        with self._cond:
            if self._closed:
                return
            self._closed = True
            self._running = False
            self._queue.close()
            self._cond.notify_all()
        thread = self._thread
        if thread is not None and thread is not threading.current_thread():
            # An in-flight request is abandoned; its row stays pending and is resent next time.
            thread.join(timeout=1.0)

    def __enter__(self) -> TingPingProducer:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def _next_row(self) -> OutboxRow | None:
        """Waits for the head row to become due. None means: shut down."""
        with self._cond:
            while True:
                if self._closed:
                    return None
                if not self._running:
                    self._cond.wait()
                    continue
                head = self._queue.head()
                if head is None:
                    self._cond.notify_all()  # wake flush() waiters
                    self._cond.wait()
                    continue
                wait_ms = head.next_attempt_at - self._now()
                if wait_ms > 0:
                    self._cond.wait(wait_ms / 1000)
                    continue
                return head

    def _worker(self) -> None:
        while True:
            row = self._next_row()
            if row is None:
                return
            headers, body = self._request(row)
            try:
                outcome = self._outcome(self._transport(self.endpoint, headers, body, self._timeout_s))
            except Exception as error:  # noqa: BLE001 - every transport failure is a retry
                outcome = _Outcome("retry", f"network error: {error}")
            with self._cond:
                if self._closed:
                    return
                callback = self._record(row, outcome)
                self._cond.notify_all()
            self._run_callback(callback)


class AsyncTingPingProducer(_ProducerCore):
    """asyncio producer for FastAPI apps, async workers and agents.

        producer = AsyncTingPingProducer(endpoint, key, secret)
        producer.send(user_id="usr_1", title="Done")      # durable immediately
        await producer.close(flush_timeout=5)

    Delivery runs as a task on the running loop; HTTP goes through a worker thread
    unless an async ``transport`` is given.
    """

    def __init__(
        self,
        endpoint: str,
        api_key: str,
        api_secret: str,
        *,
        sqlite_path: str = "tingping_outbox.db",
        request_timeout_ms: int = 10_000,
        backoff: BackoffConfig | None = None,
        max_attempts: int = 0,
        auto_start: bool = True,
        transport: AsyncTransport | None = None,
        on_delivered: Callable[[str], None] | None = None,
        on_dead_letter: Callable[[OutboxRow, str], None] | None = None,
        on_retry: Callable[[OutboxRow, str, int], None] | None = None,
        now: Callable[[], int] | None = None,
        random: Callable[[], float] | None = None,
    ) -> None:
        super().__init__(
            endpoint,
            api_key,
            api_secret,
            sqlite_path=sqlite_path,
            request_timeout_ms=request_timeout_ms,
            backoff=backoff,
            max_attempts=max_attempts,
            on_delivered=on_delivered,
            on_dead_letter=on_dead_letter,
            on_retry=on_retry,
            now=now,
            random=random,
        )
        self._transport = transport
        self._running = auto_start
        self._pump_task: asyncio.Task[None] | None = None
        self._attempt_task: asyncio.Future[HttpResponse] | None = None
        self._timer: asyncio.TimerHandle | None = None
        self._idle: list[asyncio.Future[bool]] = []
        # Inside a running loop, events left over from a previous run start moving now;
        # otherwise with the first send(), start(), wake() or flush() made inside one.
        self._kick()

    def send(self, **kwargs: Any) -> str:
        """Persists an event and returns its event id. Safe to call without awaiting."""
        event_id = self._enqueue(kwargs)
        self._kick()
        return event_id

    def start(self) -> None:
        if self._closed:
            raise ProducerClosedError()
        self._running = True
        self._kick()

    def stop(self) -> None:
        self._running = False
        self._clear_timer()

    def wake(self) -> None:
        if self._closed:
            return
        self._queue.retry_now(self._now())
        self._clear_timer()
        self._kick()

    def stats(self) -> ProducerStats:
        return ProducerStats(self._queue.pending_count(), self._queue.dead_count())

    def dead_letters(self, limit: int = 100) -> list[OutboxRow]:
        return self._queue.dead_letters(limit)

    def retry_dead_letters(self) -> int:
        count = self._queue.requeue_dead(self._now())
        self._kick()
        return count

    def purge_dead_letters(self) -> int:
        return self._queue.purge_dead()

    async def flush(self, timeout: float = 30.0) -> bool:
        if self._closed or self._queue.pending_count() == 0:
            return True
        waiter: asyncio.Future[bool] = asyncio.get_running_loop().create_future()
        self._idle.append(waiter)
        self._kick()
        try:
            return await asyncio.wait_for(asyncio.shield(waiter), timeout)
        except asyncio.TimeoutError:
            return False
        finally:
            if waiter in self._idle:
                self._idle.remove(waiter)

    async def close(self, flush_timeout: float = 0.0) -> None:
        if self._closed:
            return
        if flush_timeout > 0:
            await self.flush(flush_timeout)
        self._closed = True
        self._running = False
        self._clear_timer()
        if self._attempt_task is not None:
            self._attempt_task.cancel()  # abandon the in-flight attempt; the row stays pending
        if self._pump_task is not None:
            with contextlib.suppress(asyncio.CancelledError):
                await self._pump_task
        self._resolve_idle()
        self._queue.close()

    async def __aenter__(self) -> AsyncTingPingProducer:
        return self

    async def __aexit__(
        self, _type: type[BaseException] | None, _exc: BaseException | None, _tb: TracebackType | None
    ) -> None:
        await self.close()

    def _clear_timer(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _resolve_idle(self) -> None:
        for waiter in self._idle:
            if not waiter.done():
                waiter.set_result(True)
        self._idle.clear()

    def _kick(self) -> None:
        if not self._running or self._closed or self._pump_task is not None or self._timer is not None:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return  # no loop yet: delivery starts with the first send()/flush() inside one
        self._pump_task = loop.create_task(self._pump())

    def _wake_from_timer(self) -> None:
        self._timer = None
        self._kick()

    async def _attempt(self, row: OutboxRow) -> _Outcome:
        headers, body = self._request(row)
        if self._transport is not None:
            call: Awaitable[HttpResponse] = self._transport(self.endpoint, headers, body, self._timeout_s)
        else:
            call = asyncio.to_thread(urllib_transport, self.endpoint, headers, body, self._timeout_s)
        self._attempt_task = asyncio.ensure_future(call)
        try:
            response = await asyncio.wait_for(asyncio.shield(self._attempt_task), self._timeout_s + 1)
        except asyncio.CancelledError:
            if self._closed:
                return _Outcome("retry", "aborted by close()")
            raise
        except asyncio.TimeoutError:
            self._attempt_task.cancel()
            return _Outcome("retry", f"timed out after {int(self._timeout_s * 1000)} ms")
        except Exception as error:  # noqa: BLE001 - every transport failure is a retry
            return _Outcome("retry", f"network error: {error}")
        finally:
            self._attempt_task = None
        return self._outcome(response)

    async def _pump(self) -> None:
        try:
            await asyncio.sleep(0)  # let send() return before network I/O starts
            while self._running and not self._closed:
                head = self._queue.head()
                if head is None:
                    return
                wait_ms = head.next_attempt_at - self._now()
                if wait_ms > 0:
                    self._timer = asyncio.get_running_loop().call_later(wait_ms / 1000, self._wake_from_timer)
                    return
                outcome = await self._attempt(head)
                if self._closed:
                    return
                self._run_callback(self._record(head, outcome))
        finally:
            # Cleared here, synchronously, rather than in a done-callback: anything that runs
            # between this return and such a callback (a flush() waiter calling send()) would
            # otherwise see a pump that is no longer looking at the queue.
            self._pump_task = None
            if not self._closed and self._queue.pending_count() == 0:
                self._resolve_idle()


__all__ = [
    "USER_AGENT",
    "AsyncTingPingProducer",
    "AsyncTransport",
    "HttpResponse",
    "ProducerClosedError",
    "ProducerStats",
    "TingPingProducer",
    "Transport",
    "classify_status",
    "serialize_body",
    "urllib_transport",
]
