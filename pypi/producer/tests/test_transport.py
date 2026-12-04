"""The default standard-library transport, against a real local HTTP server."""

from __future__ import annotations

import socket
from pathlib import Path

import pytest
from httpserver import http_server

from tingping_producer import AsyncTingPingProducer, TingPingProducer, compute_signature, urllib_transport


def test_returns_status_headers_and_text() -> None:
    with http_server() as (url, recorder):
        response = urllib_transport(url + "/ok", {"X-Test": "1"}, b'{"id":"evt_1"}', 5)
    assert response.status == 202
    assert response.text == '{"status": "accepted", "event_id": "evt_1"}'
    assert {k.lower(): v for k, v in response.headers.items()}["content-type"] == "application/json"
    [request] = recorder.requests
    assert request.headers["x-test"] == "1" and request.body == b'{"id":"evt_1"}'


def test_error_statuses_are_responses_not_exceptions() -> None:
    with http_server() as (url, _):
        response = urllib_transport(url + "/bad", {}, b"{}", 5)
    assert response.status == 400
    assert "VALIDATION_ERROR" in response.text
    assert response.headers["Retry-After"] == "7"


def test_redirects_are_not_followed() -> None:
    with http_server() as (url, recorder):
        response = urllib_transport(url + "/redirect", {}, b"{}", 5)
    assert response.status == 307
    assert [r.path for r in recorder.requests] == ["/redirect"]


def test_timeouts_and_refused_connections_raise() -> None:
    with http_server() as (url, _), pytest.raises(OSError):
        urllib_transport(url + "/slow", {}, b"{}", 0.2)
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    with pytest.raises(OSError):
        urllib_transport(f"http://127.0.0.1:{port}/dispatch", {}, b"{}", 2)


def test_sync_producer_over_real_http(tmp_path: Path) -> None:
    with http_server() as (url, recorder):
        producer = TingPingProducer(url + "/ok", "tp_key", "secret", sqlite_path=str(tmp_path / "o.db"))
        event_id = producer.send(user_id="u", title="Über ✓")
        assert producer.flush(5)
        producer.close()
    [request] = recorder.requests
    assert request.headers["content-type"] == "application/json; charset=utf-8"
    assert request.headers["user-agent"].startswith("tingping-producer-python/")
    assert request.headers["x-signature"] == compute_signature("secret", request.headers["x-timestamp"], request.body)
    assert event_id.encode() in request.body and "Über ✓".encode() in request.body


async def test_async_producer_uses_a_worker_thread_for_urllib(tmp_path: Path) -> None:
    with http_server() as (url, recorder):
        producer = AsyncTingPingProducer(url + "/ok", "tp_key", "secret", sqlite_path=str(tmp_path / "o.db"))
        ids = [producer.send(user_id="u", title=str(i)) for i in range(3)]
        assert await producer.flush(5)
        await producer.close()
    assert [r.path for r in recorder.requests] == ["/ok"] * 3
    assert all(event_id.encode() in r.body for event_id, r in zip(ids, recorder.requests, strict=True))
