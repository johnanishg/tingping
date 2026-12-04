"""Checks the example: the adapter passes tingping's conformance suite and the app serves the protocol."""

from __future__ import annotations

import json
import time
from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest
from server import build_app
from settings import load_settings
from sqlite_adapter import SqliteStorageAdapter
from tingping_core import compute_signature
from tingping_core.testing import ConformanceCase, adapter_conformance_cases

_adapters: list[SqliteStorageAdapter] = []


def _fresh_adapter() -> SqliteStorageAdapter:
    adapter = SqliteStorageAdapter(":memory:")
    _adapters.append(adapter)
    return adapter


@pytest.fixture(autouse=True)
def _close_adapters() -> Iterator[None]:
    yield
    while _adapters:
        _adapters.pop().close()


@pytest.mark.parametrize("case", adapter_conformance_cases(_fresh_adapter), ids=lambda c: c.name)
async def test_sqlite_adapter_conformance(case: ConformanceCase) -> None:
    await case.run()


async def test_app_registers_devices_and_accepts_signed_events(tmp_path: Path) -> None:
    settings = load_settings(tmp_path)
    assert (tmp_path / "secrets.json").exists()
    assert load_settings(tmp_path) == settings  # secrets are generated once, then reused
    application = build_app(settings)
    transport = httpx.ASGITransport(app=application)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as http:
        assert (await http.get("/tingping/health")).json() == {"status": "ok"}
        key = (await http.get("/tingping/vapid-public-key")).json()["public_key"]
        assert key == settings.vapid_public_key

        device = {"user_id": "alice", "platform": "web", "token": "dev_alice", "topics": ["news"]}
        denied = await http.post("/tingping/devices/register", json=device)
        assert denied.status_code == 401
        ok = await http.post("/tingping/devices/register", json=device, headers={"authorization": "Bearer demo:alice"})
        assert ok.status_code == 200

        body = json.dumps({"id": "evt_example_1", "target": {"user_id": "alice"}, "notification": {"title": "Hi"}})
        timestamp = str(time.time_ns() // 1_000_000)
        signature = compute_signature(settings.producer_secret, timestamp, body.encode())
        headers = {"x-api-key": settings.producer_api_key, "x-timestamp": timestamp, "x-signature": signature}
        dispatch = await http.post("/tingping/dispatch", content=body, headers=headers)
        assert dispatch.status_code == 202
        assert dispatch.json() == {"status": "accepted", "event_id": "evt_example_1"}
    [stored] = await application.state.engine.storage.get_devices_by_topic("news")
    assert (stored.user_id, stored.tenant_id) == ("alice", "comp_99")
    await application.state.engine.close()
    application.state.engine.storage.close()
