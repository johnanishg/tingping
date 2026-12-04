from __future__ import annotations

import asyncio
import json
from typing import Any

from tingping_core import (
    ClientIdentity,
    DeviceRegistration,
    InMemoryStorageAdapter,
    ManualScheduler,
    SocketSession,
    TingPingEngine,
)


async def settle(rounds: int = 10) -> None:
    """Lets queued writer tasks and callbacks run."""
    for _ in range(rounds):
        await asyncio.sleep(0)


class FakeTransport:
    """Records what the engine sends to one WebSocket."""

    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []
        self.closed: tuple[int, str] | None = None

    async def send_text(self, text: str) -> None:
        if self.closed is not None:
            raise RuntimeError("socket is closed")
        self.sent.append(json.loads(text))

    async def close(self, code: int, reason: str) -> None:
        self.closed = (code, reason)

    def of_type(self, frame_type: str) -> list[dict[str, Any]]:
        return [f for f in self.sent if f.get("type") == frame_type]

    @property
    def notifications(self) -> list[dict[str, Any]]:
        return self.of_type("NOTIFICATION")


def device(**overrides: Any) -> DeviceRegistration:
    values: dict[str, Any] = {
        "user_id": "usr_1",
        "tenant_id": "comp_1",
        "platform": "android",
        "token": "dev_1",
        "subscription": None,
        "topics": [],
        "device_meta": {},
        "encryption_key": None,
        "updated_at": 0,
    }
    values.update(overrides)
    return DeviceRegistration(**values)


def dispatch_body(event_id: str = "evt_1", **overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "id": event_id,
        "target": {"user_id": "usr_1"},
        "notification": {"title": "Hello", "body": "World"},
        "data": {"k": "v"},
    }
    body.update(overrides)
    return body


class Harness:
    def __init__(self, **engine_options: Any) -> None:
        self.clock = ManualScheduler(start_ms=1_735_689_600_000)
        self.storage = InMemoryStorageAdapter()
        options: dict[str, Any] = {"scheduler": self.clock, "now": self.clock.now}
        options.update(engine_options)
        self.engine = TingPingEngine(self.storage, **options)
        self.events: list[tuple[str, dict[str, Any]]] = []
        for name in ("accepted", "delivered", "buffered", "acked", "pruned", "connected", "disconnected", "error"):
            self.engine.on(name, lambda payload, name=name: self.events.append((name, payload)))  # type: ignore[misc]

    def named(self, name: str) -> list[dict[str, Any]]:
        return [payload for n, payload in self.events if n == name]

    async def connect(
        self, user_id: str = "usr_1", device_id: str = "dev_1", identity: ClientIdentity | None = None
    ) -> tuple[FakeTransport, SocketSession | None]:
        transport = FakeTransport()
        session = await self.engine.accept_connection(transport, user_id, device_id, identity)
        await settle()
        return transport, session

    def disconnect(self, session: SocketSession, code: int = 1006) -> None:
        self.engine.connection_closed(session, code)

    async def flush(self) -> None:
        await self.engine.idle()
        await settle()

    async def dispatch(self, body: dict[str, Any], api_key: str | None = None) -> dict[str, str]:
        result = await self.engine.dispatch(body, api_key)
        await self.flush()
        return result
