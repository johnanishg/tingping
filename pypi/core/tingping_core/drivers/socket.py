"""WebSocket sessions (PROTOCOL.md §6)."""

from __future__ import annotations

import asyncio
import contextlib
import itertools
from collections.abc import Mapping
from typing import Any, Protocol, Union

from ..jsonutil import dumps
from ..scheduler import Cancelable


class SocketTransport(Protocol):
    """A framework-neutral view of one WebSocket connection."""

    async def send_text(self, text: str) -> None: ...

    async def close(self, code: int, reason: str) -> None: ...


_ids = itertools.count(1)
_Item = Union[str, "tuple[int, str]", None]


class SocketSession:
    """One authenticated connection of a device.

    ``send()`` never blocks: frames go through a queue drained by a single writer
    task, so frames keep their order and a slow client cannot stall fan-out.
    """

    def __init__(self, user_id: str, device_id: str, transport: SocketTransport) -> None:
        self.id = next(_ids)
        self.user_id = user_id
        self.device_id = device_id
        self._transport = transport
        self._open = True
        self._queue: asyncio.Queue[_Item] = asyncio.Queue()
        self._writer = asyncio.get_running_loop().create_task(self._run())
        self.heartbeat: Cancelable | None = None

    @property
    def is_open(self) -> bool:
        return self._open

    def send(self, frame: Mapping[str, Any]) -> bool:
        """Queues a frame. Returns False when the session is already closed."""
        if not self._open:
            return False
        self._queue.put_nowait(dumps(frame))
        return True

    def close(self, code: int, reason: str) -> None:
        """Closes after the frames already queued."""
        if not self._open:
            return
        self._open = False
        self._queue.put_nowait((code, reason))

    def mark_closed(self) -> None:
        """The peer is gone: stop the writer without sending anything else."""
        if self.heartbeat is not None:
            self.heartbeat.cancel()
            self.heartbeat = None
        self._open = False
        self._queue.put_nowait(None)

    async def wait_closed(self) -> None:
        await asyncio.shield(self._writer)

    async def _run(self) -> None:
        while True:
            item = await self._queue.get()
            if item is None:
                return
            if isinstance(item, tuple):
                with contextlib.suppress(Exception):  # already torn down
                    await self._transport.close(item[0], item[1])
                return
            try:
                await self._transport.send_text(item)
            except Exception:  # noqa: BLE001 - the receive loop reports the disconnect
                self._open = False
                return


class SocketRegistry:
    """Live sessions per device token. A device may hold several (browser tabs)."""

    def __init__(self) -> None:
        self._by_device: dict[str, set[SocketSession]] = {}

    def add(self, session: SocketSession) -> None:
        self._by_device.setdefault(session.device_id, set()).add(session)

    def remove(self, session: SocketSession) -> bool:
        """Forgets a session. Returns whether it was registered."""
        sessions = self._by_device.get(session.device_id)
        if sessions is None or session not in sessions:
            return False
        sessions.discard(session)
        if not sessions:
            del self._by_device[session.device_id]
        return True

    def sessions_for(self, device_id: str) -> list[SocketSession]:
        return sorted((s for s in self._by_device.get(device_id, ()) if s.is_open), key=lambda s: s.id)

    def is_connected(self, device_id: str) -> bool:
        return bool(self.sessions_for(device_id))

    def close_device(self, device_id: str, code: int, reason: str) -> None:
        for session in self.sessions_for(device_id):
            session.close(code, reason)

    def all_sessions(self) -> list[SocketSession]:
        return [s for sessions in self._by_device.values() for s in sessions]

    def close_all(self, code: int, reason: str) -> None:
        for session in self.all_sessions():
            session.close(code, reason)

    @property
    def device_count(self) -> int:
        return len(self._by_device)

    @property
    def session_count(self) -> int:
        return sum(len(s) for s in self._by_device.values())
