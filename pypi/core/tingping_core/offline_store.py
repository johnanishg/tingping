"""Store-and-forward buffer keyed by device token (PROTOCOL.md §7.2)."""

from __future__ import annotations

import builtins
import copy
from abc import ABC, abstractmethod
from dataclasses import dataclass

from .frames import NotificationFrame
from .protocol import MAX_BUFFERED_PER_DEVICE


@dataclass
class BufferedFrame:
    message_id: str
    frame: NotificationFrame
    #: Epoch ms after which the frame is discarded.
    expires_at: int
    #: Owner of the device when buffered; never flushed to another user's session.
    user_id: str | None = None


class OfflineStore(ABC):
    """Pluggable so multi-instance deployments can share the buffer (Redis, SQL, …)."""

    @abstractmethod
    async def append(self, device_id: str, entry: BufferedFrame) -> None:
        """Appends a frame, evicting the oldest beyond the per-device cap."""

    @abstractmethod
    async def list(self, device_id: str, now: int) -> builtins.list[BufferedFrame]:
        """Unexpired frames for a device in FIFO order."""

    @abstractmethod
    async def remove(self, device_id: str, message_id: str) -> bool:
        """Removes one frame. Returns whether it existed."""

    @abstractmethod
    async def clear(self, device_id: str) -> None:
        """Drops every frame for a device."""

    @abstractmethod
    async def purge_expired(self, now: int) -> int:
        """Drops expired frames everywhere. Returns how many were dropped."""

    @abstractmethod
    async def count(self) -> int:
        """Total number of buffered frames."""


class InMemoryOfflineStore(OfflineStore):
    def __init__(self, max_per_device: int = MAX_BUFFERED_PER_DEVICE) -> None:
        if isinstance(max_per_device, bool) or not isinstance(max_per_device, int) or max_per_device < 1:
            raise ValueError("max_per_device must be a positive integer")
        self._max = max_per_device
        self._queues: dict[str, builtins.list[BufferedFrame]] = {}

    async def append(self, device_id: str, entry: BufferedFrame) -> None:
        queue = self._queues.setdefault(device_id, [])
        queue[:] = [item for item in queue if item.message_id != entry.message_id]
        queue.append(copy.copy(entry))
        if len(queue) > self._max:
            del queue[: len(queue) - self._max]

    async def list(self, device_id: str, now: int) -> builtins.list[BufferedFrame]:
        queue = self._queues.get(device_id)
        if queue is None:
            return []
        live = [item for item in queue if item.expires_at > now]
        if len(live) != len(queue):
            self._replace(device_id, live)
        return [copy.copy(item) for item in live]

    async def remove(self, device_id: str, message_id: str) -> bool:
        queue = self._queues.get(device_id)
        if queue is None:
            return False
        for index, item in enumerate(queue):
            if item.message_id == message_id:
                del queue[index]
                if not queue:
                    del self._queues[device_id]
                return True
        return False

    async def clear(self, device_id: str) -> None:
        self._queues.pop(device_id, None)

    async def purge_expired(self, now: int) -> int:
        dropped = 0
        for device_id, queue in list(self._queues.items()):
            live = [item for item in queue if item.expires_at > now]
            dropped += len(queue) - len(live)
            self._replace(device_id, live)
        return dropped

    async def count(self) -> int:
        return sum(len(queue) for queue in self._queues.values())

    def _replace(self, device_id: str, queue: builtins.list[BufferedFrame]) -> None:
        if queue:
            self._queues[device_id] = queue
        else:
            self._queues.pop(device_id, None)
