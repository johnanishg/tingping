"""Connects tingping to the host's database (PROTOCOL.md §8)."""

from __future__ import annotations

from abc import ABC, abstractmethod

from .models import DeviceRegistration


class PushStorageAdapter(ABC):
    """Five async methods over your own device table.

    Implementations must be safe to call concurrently. Wrap blocking database
    drivers with ``asyncio.to_thread``.
    """

    @abstractmethod
    async def save_device(self, record: DeviceRegistration) -> None:
        """Inserts or replaces the registration identified by ``record.token``."""

    @abstractmethod
    async def remove_device(self, token: str) -> None:
        """Deletes a registration. Unknown tokens are not an error."""

    @abstractmethod
    async def get_devices_by_user_id(self, user_id: str) -> list[DeviceRegistration]:
        """All devices registered to a user."""

    @abstractmethod
    async def get_devices_by_tenant_id(self, tenant_id: str) -> list[DeviceRegistration]:
        """All devices of every user in a tenant / organization."""

    @abstractmethod
    async def get_devices_by_topic(self, topic: str) -> list[DeviceRegistration]:
        """All devices subscribed to a pub/sub topic."""


class InMemoryStorageAdapter(PushStorageAdapter):
    """A process-local adapter for tests, demos and single-instance deployments."""

    def __init__(self) -> None:
        self._devices: dict[str, DeviceRegistration] = {}

    async def save_device(self, record: DeviceRegistration) -> None:
        self._devices[record.token] = record.copy()

    async def remove_device(self, token: str) -> None:
        self._devices.pop(token, None)

    async def get_devices_by_user_id(self, user_id: str) -> list[DeviceRegistration]:
        return [d.copy() for d in self._devices.values() if d.user_id == user_id]

    async def get_devices_by_tenant_id(self, tenant_id: str) -> list[DeviceRegistration]:
        return [d.copy() for d in self._devices.values() if d.tenant_id == tenant_id]

    async def get_devices_by_topic(self, topic: str) -> list[DeviceRegistration]:
        return [d.copy() for d in self._devices.values() if topic in d.topics]

    def __len__(self) -> int:
        return len(self._devices)
