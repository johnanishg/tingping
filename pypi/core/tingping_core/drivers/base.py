"""The push driver interface (PROTOCOL.md §7.2, §7.3)."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Literal

from ..frames import NotificationFrame
from ..models import DeviceRegistration
from ..protocol import Priority


@dataclass(frozen=True)
class PushContext:
    ttl_seconds: int
    priority: Priority
    collapse_key: str | None


@dataclass(frozen=True)
class DriverResult:
    """Outcome of a push attempt.

    - ``delivered``: the OS can show the complete notification; the buffered frame is dropped.
    - ``wakeup``: only a wake-up or truncated payload was sent; the frame stays buffered.
    - ``gone``: the token is permanently invalid; the device is removed.
    - ``failed``: transient or unknown failure; the frame stays buffered.
    """

    status: Literal["delivered", "wakeup", "gone", "failed"]
    reason: str | None = None
    error: BaseException | None = None

    @classmethod
    def delivered(cls) -> DriverResult:
        return cls("delivered")

    @classmethod
    def wakeup(cls) -> DriverResult:
        return cls("wakeup")

    @classmethod
    def gone(cls, reason: str) -> DriverResult:
        return cls("gone", reason)

    @classmethod
    def failed(cls, reason: str, error: BaseException | None = None) -> DriverResult:
        return cls("failed", reason, error)


class PushDriver(ABC):
    """A push transport. Custom drivers (e.g. an Android relay) take precedence over built-ins."""

    #: Short name used in events and logs, e.g. ``webpush``.
    name: str = "custom"

    @abstractmethod
    def supports(self, device: DeviceRegistration) -> bool:
        """Whether this driver can reach the device."""

    @abstractmethod
    async def send(self, device: DeviceRegistration, frame: NotificationFrame, context: PushContext) -> DriverResult:
        """Sends one frame. Exceptions count as ``failed``."""

    async def close(self) -> None:  # noqa: B027 - optional hook
        """Releases connections. Called by ``TingPingEngine.close()``."""
