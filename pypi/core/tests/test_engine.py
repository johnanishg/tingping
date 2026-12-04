from __future__ import annotations

import json
from typing import Any

import pytest
from helpers import Harness, device, dispatch_body, settle

from tingping_core import (
    ClientIdentity,
    DeviceRegistration,
    DriverResult,
    InMemoryStorageAdapter,
    NotificationFrame,
    PushContext,
    PushDriver,
    TingPingEngine,
    TingPingError,
    compute_signature,
)

REGISTER = {"user_id": "usr_1", "platform": "android", "token": "dev_1", "topics": ["news"]}


# ----------------------------------------------------------------- devices


async def test_register_stores_record_stamped_with_updated_at() -> None:
    h = Harness()
    record = await h.engine.register_device({**REGISTER, "device_meta": {"os": "x"}}, None)
    assert record.updated_at == h.clock.now()
    [stored] = await h.storage.get_devices_by_user_id("usr_1")
    assert stored == record
    assert stored.topics == ["news"] and stored.device_meta == {"os": "x"} and stored.tenant_id is None


async def test_register_rejects_user_id_mismatch() -> None:
    h = Harness()
    with pytest.raises(TingPingError) as info:
        await h.engine.register_device(REGISTER, ClientIdentity("someone_else"))
    assert (info.value.status, info.value.code) == (403, "FORBIDDEN")


async def test_register_tenant_rules() -> None:
    h = Harness()
    with pytest.raises(TingPingError) as info:
        await h.engine.register_device({**REGISTER, "tenant_id": "t2"}, ClientIdentity("usr_1", "t1"))
    assert info.value.code == "FORBIDDEN"
    record = await h.engine.register_device(REGISTER, ClientIdentity("usr_1", "t1"))
    assert record.tenant_id == "t1"


async def test_register_propagates_validation_errors() -> None:
    h = Harness()
    with pytest.raises(TingPingError) as info:
        await h.engine.register_device({"user_id": "u"}, None)
    assert info.value.code == "VALIDATION_ERROR"


async def test_unregister_only_removes_owned_devices() -> None:
    h = Harness()
    await h.storage.save_device(device(token="mine"))
    await h.storage.save_device(device(token="theirs", user_id="usr_2"))
    await h.engine.unregister_device({"token": "theirs"}, ClientIdentity("usr_1"))
    assert len(await h.storage.get_devices_by_user_id("usr_2")) == 1
    await h.engine.unregister_device({"token": "mine"}, ClientIdentity("usr_1"))
    assert await h.storage.get_devices_by_user_id("usr_1") == []


async def test_unregister_discards_buffer_and_closes_sessions() -> None:
    h = Harness()
    await h.storage.save_device(device())
    await h.dispatch(dispatch_body())
    assert (await h.engine.stats()).buffered_frames == 1
    transport, _ = await h.connect()
    await h.engine.unregister_device({"token": "dev_1"}, None)
    await settle()
    assert transport.closed == (1000, "UNREGISTERED")
    assert (await h.engine.stats()).buffered_frames == 0


async def test_token_changing_owner_closes_previous_sessions() -> None:
    h = Harness()
    await h.storage.save_device(device())
    transport, _ = await h.connect()
    await h.engine.register_device({**REGISTER, "user_id": "usr_2"}, None)
    await settle()
    assert transport.closed == (4403, "FORBIDDEN")


async def test_frames_buffered_for_a_previous_owner_are_never_flushed() -> None:
    h = Harness()
    await h.storage.save_device(device())
    await h.dispatch(dispatch_body())
    await h.engine.register_device({**REGISTER, "user_id": "usr_2"}, None)
    transport, _ = await h.connect("usr_2", "dev_1")
    assert transport.notifications == []
    assert (await h.engine.stats()).buffered_frames == 0


# --------------------------------------------------------------- websockets


@pytest.mark.parametrize(("user_id", "device_id"), [(None, "dev_1"), ("usr_1", None), ("", "dev_1")])
async def test_missing_parameters_close_4400(user_id: str | None, device_id: str | None) -> None:
    h = Harness()
    transport, session = await h.connect(user_id, device_id)  # type: ignore[arg-type]
    assert session is None and transport.closed == (4400, "BAD_REQUEST")


async def test_identity_mismatch_closes_4403() -> None:
    h = Harness()
    await h.storage.save_device(device())
    transport, session = await h.connect(identity=ClientIdentity("usr_2"))
    assert session is None and transport.closed == (4403, "FORBIDDEN")


async def test_unregistered_device_closes_4404() -> None:
    h = Harness()
    await h.storage.save_device(device(user_id="usr_2"))
    transport, session = await h.connect("usr_1", "dev_1")
    assert session is None and transport.closed == (4404, "DEVICE_NOT_REGISTERED")


async def test_ready_ping_pong() -> None:
    h = Harness(heartbeat_interval_ms=10_000)
    await h.storage.save_device(device())
    transport, session = await h.connect()
    assert session is not None
    assert transport.sent[0] == {
        "type": "READY",
        "device_id": "dev_1",
        "heartbeat_interval_ms": 10_000,
        "server_time": h.clock.now(),
    }
    h.engine.handle_client_message(session, '{"type":"PING"}')
    await settle()
    assert transport.sent[-1] == {"type": "PONG"}
    assert h.named("connected") == [{"user_id": "usr_1", "device_id": "dev_1"}]


@pytest.mark.parametrize(
    ("raw", "message"),
    [
        (None, "binary frames are not supported"),
        ("nope", "frame is not valid JSON"),
        ("[]", "frame must be a JSON object"),
        ('{"type":"ACK"}', "ACK requires a non-empty message_id"),
        ('{"type":"HELLO"}', 'unknown frame type "HELLO"'),
        ("{}", "unknown frame type undefined"),
    ],
)
async def test_invalid_frames_get_error_and_stay_open(raw: str | None, message: str) -> None:
    h = Harness()
    await h.storage.save_device(device())
    transport, session = await h.connect()
    assert session is not None
    h.engine.handle_client_message(session, raw)
    await settle()
    assert transport.sent[-1] == {"type": "ERROR", "code": "INVALID_FRAME", "message": message}
    assert transport.closed is None


async def test_silent_connections_close_4408_and_frames_reset_the_timer() -> None:
    h = Harness(heartbeat_timeout_ms=60_000)
    await h.storage.save_device(device())
    transport, session = await h.connect()
    assert session is not None
    await h.clock.advance(59_000)
    h.engine.handle_client_message(session, '{"type":"PING"}')
    await h.clock.advance(59_000)
    assert transport.closed is None
    await h.clock.advance(1_000)
    await settle()
    assert transport.closed == (4408, "HEARTBEAT_TIMEOUT")


# ----------------------------------------------------- fan-out and buffering


async def test_delivers_over_websocket_and_keeps_frame_until_ack() -> None:
    h = Harness()
    await h.storage.save_device(device())
    transport, session = await h.connect()
    assert session is not None
    await h.dispatch(dispatch_body())
    [frame] = transport.notifications
    assert frame["event_id"] == "evt_1" and frame["message_id"].startswith("msg_")
    assert list(frame) == [
        "type",
        "message_id",
        "event_id",
        "collapse_key",
        "collapsed_count",
        "notification",
        "data",
        "timestamp",
    ]
    assert h.named("delivered") == [{"message_id": frame["message_id"], "token": "dev_1", "channel": "websocket"}]
    assert (await h.engine.stats()).buffered_frames == 1
    h.engine.handle_client_message(session, json.dumps({"type": "ACK", "message_id": frame["message_id"]}))
    await h.flush()
    assert (await h.engine.stats()).buffered_frames == 0
    assert h.named("acked") == [{"message_id": frame["message_id"], "token": "dev_1"}]


async def test_redelivers_unacknowledged_frame_after_reconnect() -> None:
    h = Harness()
    await h.storage.save_device(device())
    first, session = await h.connect()
    assert session is not None
    await h.dispatch(dispatch_body())
    h.disconnect(session)
    second, _ = await h.connect()
    assert [f["message_id"] for f in second.notifications] == [f["message_id"] for f in first.notifications]


async def test_flushes_buffer_fifo_after_ready() -> None:
    h = Harness()
    await h.storage.save_device(device())
    for i in range(3):
        await h.dispatch(dispatch_body(f"evt_{i}"))
    transport, _ = await h.connect()
    assert transport.sent[0]["type"] == "READY"
    assert [f["event_id"] for f in transport.notifications] == ["evt_0", "evt_1", "evt_2"]
    assert len(h.named("buffered")) == 3


async def test_drops_expired_frames() -> None:
    h = Harness(purge_interval_ms=1_000)
    await h.storage.save_device(device())
    await h.dispatch(dispatch_body(options={"ttl_seconds": 5}))
    await h.clock.advance(5_000)
    await h.flush()
    assert (await h.engine.stats()).buffered_frames == 0
    transport, _ = await h.connect()
    assert transport.notifications == []


async def test_ttl_zero_is_not_buffered() -> None:
    h = Harness()
    await h.storage.save_device(device())
    await h.dispatch(dispatch_body(options={"ttl_seconds": 0}))
    assert (await h.engine.stats()).buffered_frames == 0
    assert h.named("buffered") == []


async def test_buffer_is_capped_per_device() -> None:
    h = Harness(max_buffered_per_device=2)
    await h.storage.save_device(device())
    for i in range(4):
        await h.dispatch(dispatch_body(f"evt_{i}"))
    transport, _ = await h.connect()
    assert [f["event_id"] for f in transport.notifications] == ["evt_2", "evt_3"]


async def test_fans_out_to_tenant_devices_and_every_tab() -> None:
    h = Harness()
    await h.storage.save_device(device(token="a", user_id="u1", tenant_id="t"))
    await h.storage.save_device(device(token="b", user_id="u2", tenant_id="t"))
    await h.storage.save_device(device(token="c", user_id="u3", tenant_id="other"))
    tab1, _ = await h.connect("u1", "a")
    tab2, _ = await h.connect("u1", "a")
    other, _ = await h.connect("u2", "b")
    outsider, _ = await h.connect("u3", "c")
    await h.dispatch(dispatch_body(target={"tenant_id": "t"}))
    assert len(tab1.notifications) == len(tab2.notifications) == len(other.notifications) == 1
    assert outsider.notifications == []
    assert tab1.notifications[0]["message_id"] == other.notifications[0]["message_id"]


async def test_intersects_tenant_and_topic() -> None:
    h = Harness()
    await h.storage.save_device(device(token="a", tenant_id="t", topics=["x"]))
    await h.storage.save_device(device(token="b", tenant_id="t", topics=["y"]))
    await h.storage.save_device(device(token="c", tenant_id="u", topics=["x"]))
    audience = await h.engine.resolve_audience({"user_id": None, "tenant_id": "t", "topic": "x"})
    assert [d.token for d in audience] == ["a"]


async def test_duplicate_event_ids_per_api_key() -> None:
    h = Harness()
    assert (await h.engine.dispatch(dispatch_body(), "k1"))["status"] == "accepted"
    assert await h.engine.dispatch(dispatch_body(), "k1") == {"status": "duplicate", "event_id": "evt_1"}
    assert (await h.engine.dispatch(dispatch_body(), "k2"))["status"] == "accepted"
    assert [e["duplicate"] for e in h.named("accepted")] == [False, True, False]


async def test_event_ids_are_forgotten_after_the_window() -> None:
    h = Harness(idempotency_window_ms=1_000)
    await h.engine.dispatch(dispatch_body())
    await h.clock.advance(1_000)
    assert (await h.engine.dispatch(dispatch_body()))["status"] == "accepted"


async def test_send_accepts_producer_keywords() -> None:
    h = Harness()
    await h.storage.save_device(device())
    transport, _ = await h.connect()
    result = await h.engine.send(user_id="usr_1", title="Hi", data={"a": 1}, priority="high")
    await h.flush()
    assert result["event_id"].startswith("evt_")
    assert transport.notifications[0]["notification"]["title"] == "Hi"
    with pytest.raises(ValueError):
        await h.engine.send(title="no target")


async def test_storage_failures_become_error_events() -> None:
    class Broken(InMemoryStorageAdapter):
        async def get_devices_by_user_id(self, user_id: str) -> list[DeviceRegistration]:
            raise RuntimeError("db down")

    h = Harness()
    h.engine = TingPingEngine(Broken(), scheduler=h.clock, now=h.clock.now)
    errors: list[dict[str, Any]] = []
    h.engine.on("error", errors.append)
    await h.dispatch(dispatch_body())
    assert "storage lookup failed" in errors[0]["context"]
    transport, session = await h.connect()
    assert session is None and transport.closed == (1011, "INTERNAL_ERROR")


# --------------------------------------------------------------- push drivers


class RecordingDriver(PushDriver):
    name = "fake"

    def __init__(self, result: DriverResult | Exception) -> None:
        self.result = result
        self.calls: list[tuple[str, PushContext]] = []

    def supports(self, device: DeviceRegistration) -> bool:
        return device.platform == "ios"

    async def send(self, device: DeviceRegistration, frame: NotificationFrame, context: PushContext) -> DriverResult:
        self.calls.append((frame["event_id"], context))
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


async def _push(result: DriverResult | Exception) -> tuple[Harness, RecordingDriver]:
    driver = RecordingDriver(result)
    h = Harness(drivers=[driver])
    await h.storage.save_device(device(platform="ios", token="apns_tok"))
    await h.dispatch(dispatch_body(options={"priority": "high", "ttl_seconds": 60, "collapse_key": "k"}))
    await h.clock.advance(3_000)
    await h.flush()
    return h, driver


async def test_driver_gets_context_and_delivered_drops_the_frame() -> None:
    h, driver = await _push(DriverResult.delivered())
    assert driver.calls == [("evt_1", PushContext(60, "high", "k"))]
    assert (await h.engine.stats()).buffered_frames == 0
    assert h.named("delivered")[0]["channel"] == "fake"


async def test_wakeup_keeps_the_frame() -> None:
    h, _ = await _push(DriverResult.wakeup())
    assert (await h.engine.stats()).buffered_frames == 1
    assert h.named("delivered")[0]["channel"] == "fake:wakeup"


async def test_gone_removes_the_device() -> None:
    h, _ = await _push(DriverResult.gone("Unregistered"))
    assert await h.storage.get_devices_by_user_id("usr_1") == []
    assert (await h.engine.stats()).buffered_frames == 0
    assert h.named("pruned") == [{"token": "apns_tok", "reason": "Unregistered"}]


@pytest.mark.parametrize("result", [DriverResult.failed("503"), RuntimeError("boom")])
async def test_failures_keep_the_frame(result: DriverResult | Exception) -> None:
    h, _ = await _push(result)
    assert (await h.engine.stats()).buffered_frames == 1
    assert len(h.named("buffered")) == 1


async def test_push_is_skipped_while_a_socket_is_live() -> None:
    driver = RecordingDriver(DriverResult.delivered())
    h = Harness(drivers=[driver])
    await h.storage.save_device(device(platform="ios", token="apns_tok"))
    transport, _ = await h.connect("usr_1", "apns_tok")
    await h.dispatch(dispatch_body())
    assert driver.calls == []
    assert len(transport.notifications) == 1


# -------------------------------------------------------- collapse, lifecycle


async def test_custom_collapse_formatter() -> None:
    def formatter(events: Any, count: int) -> tuple[dict[str, Any], dict[str, Any]]:
        return (
            {"title": f"{count} updates", "body": ", ".join(e["notification"]["title"] for e in events), "icon": None,
             "click_action": None},
            {"ids": [e["id"] for e in events]},
        )  # fmt: skip

    h = Harness(collapse_formatter=formatter)
    await h.storage.save_device(device())
    transport, _ = await h.connect()
    for i in range(3):
        await h.engine.dispatch(dispatch_body(f"e{i}", notification={"title": f"t{i}"}, options={"collapse_key": "k"}))
    await h.clock.advance(3_000)
    await h.flush()
    [frame] = transport.notifications
    assert frame["notification"]["title"] == "3 updates"
    assert frame["notification"]["body"] == "t0, t1, t2"
    assert frame["data"] == {"ids": ["e0", "e1", "e2"]}
    assert frame["collapsed_count"] == 3


async def test_close_flushes_collapse_windows_closes_sockets_and_refuses_work() -> None:
    h = Harness()
    await h.storage.save_device(device())
    transport, _ = await h.connect()
    await h.engine.dispatch(dispatch_body(options={"collapse_key": "k", "collapse_window_ms": 60_000}))
    await h.engine.close()
    assert len(transport.notifications) == 1
    assert transport.closed == (1001, "GOING_AWAY")
    assert h.engine.is_closed
    with pytest.raises(TingPingError) as info:
        await h.engine.dispatch(dispatch_body("evt_2"))
    assert (info.value.status, info.value.code) == (503, "SHUTTING_DOWN")
    late, session = await h.connect()
    assert session is None and late.closed == (1001, "GOING_AWAY")
    await h.engine.close()  # idempotent


async def test_requires_storage() -> None:
    with pytest.raises(TypeError):
        TingPingEngine(None)  # type: ignore[arg-type]


async def test_secret_table_and_resolver() -> None:
    body = json.dumps(dispatch_body()).encode()
    h = Harness(producer_secrets={"k": "s"})
    now = str(h.clock.now())

    def headers(key: str, secret: str) -> dict[str, str]:
        return {"x-api-key": key, "x-timestamp": now, "x-signature": compute_signature(secret, now, body)}

    assert (await h.engine.handle_dispatch_request(headers("k", "s"), body))["status"] == "accepted"
    for bogus in ("__class__", "keys", "get"):
        with pytest.raises(TingPingError) as info:
            await h.engine.handle_dispatch_request(headers(bogus, "s"), body)
        assert info.value.code == "UNKNOWN_API_KEY"

    async def resolver(key: str) -> str | None:
        return "async-secret" if key == "k2" else None

    h2 = Harness(producer_secrets=resolver)
    result = await h2.engine.handle_dispatch_request(headers("k2", "async-secret"), body)
    assert result["status"] == "accepted"


async def test_rejects_oversized_bodies_before_auth() -> None:
    h = Harness()
    with pytest.raises(TingPingError) as info:
        await h.engine.handle_dispatch_request({}, b" " * 65_537)
    assert info.value.status == 413
