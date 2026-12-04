from __future__ import annotations

import pytest

from tingping_core import BufferedFrame, InMemoryOfflineStore, InMemoryStorageAdapter
from tingping_core.testing import ConformanceCase, adapter_conformance_cases


@pytest.mark.parametrize("case", adapter_conformance_cases(InMemoryStorageAdapter), ids=lambda c: c.name)
async def test_in_memory_adapter_conformance(case: ConformanceCase) -> None:
    await case.run()


async def test_conformance_accepts_async_factories() -> None:
    async def factory() -> InMemoryStorageAdapter:
        return InMemoryStorageAdapter()

    for case in adapter_conformance_cases(factory):
        await case.run()


async def test_conformance_catches_a_broken_adapter() -> None:
    class Leaky(InMemoryStorageAdapter):
        async def remove_device(self, token: str) -> None:  # forgets to delete
            return None

    failures = []
    for case in adapter_conformance_cases(Leaky):
        try:
            await case.run()
        except AssertionError:
            failures.append(case.name)
    assert failures == ["remove_device deletes the token and ignores unknown tokens"]


def _frame(message_id: str) -> BufferedFrame:
    return BufferedFrame(message_id, {"message_id": message_id}, expires_at=100)  # type: ignore[typeddict-item]


async def test_offline_store_fifo_dedupe_cap_and_expiry() -> None:
    store = InMemoryOfflineStore(max_per_device=3)
    for mid in ("a", "b", "c", "b", "d"):
        await store.append("dev", _frame(mid))
    assert [f.message_id for f in await store.list("dev", 0)] == ["c", "b", "d"]
    assert await store.remove("dev", "b") is True
    assert await store.remove("dev", "zz") is False
    assert await store.count() == 2
    assert await store.purge_expired(100) == 2
    assert await store.list("dev", 0) == []
    with pytest.raises(ValueError):
        InMemoryOfflineStore(0)
