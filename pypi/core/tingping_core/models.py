"""The device record persisted by storage adapters (PROTOCOL.md §5, §8)."""

from __future__ import annotations

import copy
from dataclasses import dataclass, field
from typing import Any

from .protocol import Platform
from .validation import WebPushSubscription


@dataclass
class DeviceRegistration:
    user_id: str
    tenant_id: str | None
    platform: Platform
    token: str
    subscription: WebPushSubscription | None = None
    topics: list[str] = field(default_factory=list)
    device_meta: dict[str, Any] = field(default_factory=dict)
    encryption_key: str | None = None
    #: Epoch milliseconds of the last registration.
    updated_at: int = 0

    def copy(self) -> DeviceRegistration:
        return copy.deepcopy(self)


@dataclass(frozen=True)
class ClientIdentity:
    """Identity returned by the host's ``authenticate`` hook (PROTOCOL.md §3.2)."""

    user_id: str
    tenant_id: str | None = None
