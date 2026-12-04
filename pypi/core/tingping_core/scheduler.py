"""Timers behind an interface, so collapse windows and heartbeats run in virtual time in tests."""

from __future__ import annotations

import asyncio
import heapq
import itertools
from collections.abc import Callable
from typing import Protocol


class Cancelable(Protocol):
    def cancel(self) -> None: ...


class Scheduler(Protocol):
    def call_later(self, delay_ms: int, callback: Callable[[], None]) -> Cancelable:
        """Runs ``callback`` once after ``delay_ms`` milliseconds."""
        ...


class AsyncioScheduler:
    """The default: the running event loop's ``call_later``."""

    def call_later(self, delay_ms: int, callback: Callable[[], None]) -> Cancelable:
        return asyncio.get_running_loop().call_later(max(0, delay_ms) / 1000, callback)


class _ManualTimer:
    def __init__(self) -> None:
        self.cancelled = False

    def cancel(self) -> None:
        self.cancelled = True


class ManualScheduler:
    """A virtual clock for tests: ``advance(ms)`` fires due timers in order.

    Pass ``scheduler.now`` as the engine clock so timestamps follow virtual time.
    """

    def __init__(self, start_ms: int = 0) -> None:
        self.time_ms = start_ms
        self._queue: list[tuple[int, int, _ManualTimer, Callable[[], None]]] = []
        self._seq = itertools.count()

    def now(self) -> int:
        return self.time_ms

    def call_later(self, delay_ms: int, callback: Callable[[], None]) -> Cancelable:
        timer = _ManualTimer()
        heapq.heappush(self._queue, (self.time_ms + max(0, delay_ms), next(self._seq), timer, callback))
        return timer

    @property
    def pending(self) -> int:
        return sum(1 for _, _, timer, _ in self._queue if not timer.cancelled)

    async def advance(self, ms: int) -> None:
        """Moves the clock forward, firing due timers and letting their tasks run."""
        target = self.time_ms + ms
        while self._queue and self._queue[0][0] <= target:
            due, _, timer, callback = heapq.heappop(self._queue)
            self.time_ms = max(self.time_ms, due)
            if not timer.cancelled:
                callback()
                await _settle()
        self.time_ms = target
        await _settle()


async def _settle() -> None:
    for _ in range(5):
        await asyncio.sleep(0)
