"""Storage adapter conformance suite, usable with any test runner.

    import pytest
    from tingping_core.testing import adapter_conformance_cases

    @pytest.mark.parametrize("case", adapter_conformance_cases(make_adapter), ids=lambda c: c.name)
    async def test_adapter(case):
        await case.run()

The factory must return an adapter (or an awaitable of one) backed by empty storage.
"""

from __future__ import annotations

import inspect
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from typing import Any, Union

from .adapter import PushStorageAdapter
from .models import DeviceRegistration

AdapterFactory = Callable[[], Union[PushStorageAdapter, Awaitable[PushStorageAdapter]]]


@dataclass(frozen=True)
class ConformanceCase:
    name: str
    run: Callable[[], Awaitable[None]]


def make_device(**overrides: Any) -> DeviceRegistration:
    base = DeviceRegistration(
        user_id="usr_1",
        tenant_id="comp_1",
        platform="web",
        token="tok_1",
        subscription=None,
        topics=[],
        device_meta={},
        encryption_key=None,
        updated_at=1_735_689_600_000,
    )
    return replace(base, **overrides)


def _tokens(devices: list[DeviceRegistration]) -> list[str]:
    return sorted(d.token for d in devices)


def adapter_conformance_cases(factory: AdapterFactory) -> list[ConformanceCase]:
    async def make() -> PushStorageAdapter:
        adapter = factory()
        if inspect.isawaitable(adapter):
            return await adapter
        return adapter

    async def stores_every_field() -> None:
        adapter = await make()
        device = make_device(
            subscription={"endpoint": "https://push.example/1", "keys": {"p256dh": "p", "auth": "a"}},
            topics=["invoices", "payments"],
            device_meta={"os": "Windows 11", "app_version": "1.0.0"},
            encryption_key="AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
        )
        await adapter.save_device(device)
        found = await adapter.get_devices_by_user_id("usr_1")
        assert found == [device], found

    async def upserts_by_token() -> None:
        adapter = await make()
        await adapter.save_device(make_device(token="shared", user_id="usr_1", topics=["a"]))
        await adapter.save_device(make_device(token="shared", user_id="usr_2", topics=["b"]))
        assert await adapter.get_devices_by_user_id("usr_1") == []
        moved = await adapter.get_devices_by_user_id("usr_2")
        assert len(moved) == 1 and moved[0].topics == ["b"], moved
        assert await adapter.get_devices_by_topic("a") == []

    async def removes() -> None:
        adapter = await make()
        await adapter.save_device(make_device(token="tok_a"))
        await adapter.save_device(make_device(token="tok_b"))
        await adapter.remove_device("tok_a")
        await adapter.remove_device("does-not-exist")
        assert _tokens(await adapter.get_devices_by_user_id("usr_1")) == ["tok_b"]

    async def by_tenant() -> None:
        adapter = await make()
        await adapter.save_device(make_device(token="t1", user_id="u1", tenant_id="comp_99"))
        await adapter.save_device(make_device(token="t2", user_id="u2", tenant_id="comp_99"))
        await adapter.save_device(make_device(token="t3", user_id="u3", tenant_id="comp_42"))
        await adapter.save_device(make_device(token="t4", user_id="u4", tenant_id=None))
        assert _tokens(await adapter.get_devices_by_tenant_id("comp_99")) == ["t1", "t2"]
        assert _tokens(await adapter.get_devices_by_tenant_id("comp_42")) == ["t3"]
        assert await adapter.get_devices_by_tenant_id("nope") == []

    async def by_topic() -> None:
        adapter = await make()
        await adapter.save_device(make_device(token="t1", user_id="u1", topics=["invoices"]))
        await adapter.save_device(make_device(token="t2", user_id="u2", tenant_id="x", topics=["invoices", "payments"]))
        await adapter.save_device(make_device(token="t3", user_id="u3", topics=["payments"]))
        assert _tokens(await adapter.get_devices_by_topic("invoices")) == ["t1", "t2"]
        assert _tokens(await adapter.get_devices_by_topic("payments")) == ["t2", "t3"]
        assert await adapter.get_devices_by_topic("none") == []

    async def returns_copies() -> None:
        adapter = await make()
        await adapter.save_device(make_device(topics=["a"]))
        first = await adapter.get_devices_by_user_id("usr_1")
        first[0].topics.append("mutated")
        again = await adapter.get_devices_by_user_id("usr_1")
        assert again[0].topics == ["a"], again

    async def unknown_user() -> None:
        adapter = await make()
        assert await adapter.get_devices_by_user_id("ghost") == []

    return [
        ConformanceCase("save_device stores every field and get_devices_by_user_id returns it", stores_every_field),
        ConformanceCase("save_device upserts by token, including a change of owner", upserts_by_token),
        ConformanceCase("remove_device deletes the token and ignores unknown tokens", removes),
        ConformanceCase("get_devices_by_tenant_id spans every user of the tenant only", by_tenant),
        ConformanceCase("get_devices_by_topic returns subscribers across users and tenants", by_topic),
        ConformanceCase("returned records are copies: mutating them does not change storage", returns_copies),
        ConformanceCase("unknown users return an empty list", unknown_user),
    ]


__all__ = ["AdapterFactory", "ConformanceCase", "adapter_conformance_cases", "make_device"]
