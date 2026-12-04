"""The tingping server engine (PROTOCOL.md §4–§7)."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import logging
from collections.abc import Callable, Coroutine, Mapping
from dataclasses import dataclass
from typing import Any, Literal, Union

from .adapter import PushStorageAdapter
from .collapse import BurstCollapser, CollapsedMessage, CollapseFormatter
from .drivers.base import DriverResult, PushContext, PushDriver
from .drivers.socket import SocketRegistry, SocketSession, SocketTransport
from .errors import TingPingError
from .frames import PONG_FRAME, NotificationFrame, build_notification_frame, error_frame, ready_frame
from .hmac_auth import SecretResolver, verify_signed_request
from .idempotency import IdempotencyCache
from .jsonutil import parse_json_body
from .models import ClientIdentity, DeviceRegistration
from .offline_store import BufferedFrame, InMemoryOfflineStore, OfflineStore
from .protocol import (
    HEARTBEAT_INTERVAL_MS,
    HEARTBEAT_TIMEOUT_MS,
    IDEMPOTENCY_MAX_ENTRIES,
    IDEMPOTENCY_WINDOW_MS,
    MAX_BODY_BYTES,
    MAX_BUFFERED_PER_DEVICE,
    TIMESTAMP_TOLERANCE_MS,
    CloseCode,
)
from .scheduler import AsyncioScheduler, Cancelable, Scheduler
from .send_input import build_dispatch_body
from .ulid import new_event_id, new_message_id, now_ms
from .validation import (
    ClientFrameError,
    DispatchRequest,
    DispatchTarget,
    parse_client_frame,
    validate_dispatch,
    validate_register,
    validate_unregister,
)

EventName = Literal["accepted", "delivered", "buffered", "acked", "pruned", "connected", "disconnected", "error"]
Listener = Callable[[dict[str, Any]], None]
ProducerSecrets = Union[Mapping[str, str], SecretResolver, None]


@dataclass(frozen=True)
class EngineStats:
    connected_devices: int
    sessions: int
    pending_collapse_buckets: int
    buffered_frames: int


def _secret_resolver(secrets: ProducerSecrets) -> SecretResolver:
    if secrets is None:
        return lambda _key: None
    if callable(secrets):
        return secrets
    table = dict(secrets)

    def lookup(api_key: str) -> str | None:
        secret = table.get(api_key)
        return secret if isinstance(secret, str) else None

    return lookup


class TingPingEngine:
    """Device registry, signed dispatch intake, burst collapse, fan-out over
    WebSockets and push drivers, and store-and-forward.

    Framework-neutral: :func:`tingping_core.create_router` exposes it through FastAPI.
    Timers start lazily inside the running event loop, so the engine can be created
    at import time.
    """

    def __init__(
        self,
        storage: PushStorageAdapter,
        *,
        producer_secrets: ProducerSecrets = None,
        vapid: Any = None,
        apns: Any = None,
        drivers: list[PushDriver] | None = None,
        offline_store: OfflineStore | None = None,
        collapse_formatter: CollapseFormatter | None = None,
        logger: logging.Logger | None = None,
        now: Callable[[], int] | None = None,
        scheduler: Scheduler | None = None,
        timestamp_tolerance_ms: int = TIMESTAMP_TOLERANCE_MS,
        heartbeat_interval_ms: int = HEARTBEAT_INTERVAL_MS,
        heartbeat_timeout_ms: int = HEARTBEAT_TIMEOUT_MS,
        max_buffered_per_device: int = MAX_BUFFERED_PER_DEVICE,
        idempotency_window_ms: int = IDEMPOTENCY_WINDOW_MS,
        idempotency_max_entries: int = IDEMPOTENCY_MAX_ENTRIES,
        purge_interval_ms: int = 60_000,
    ) -> None:
        if storage is None:
            raise TypeError("TingPingEngine requires a storage adapter")
        self.storage = storage
        self.logger = logger or logging.getLogger("tingping")
        self._now = now or now_ms
        self._scheduler: Scheduler = scheduler or AsyncioScheduler()
        self._resolve_secret = _secret_resolver(producer_secrets)
        self._offline = offline_store or InMemoryOfflineStore(max_buffered_per_device)
        self._idempotency = IdempotencyCache(idempotency_window_ms, idempotency_max_entries)
        self._tolerance_ms = timestamp_tolerance_ms
        self._heartbeat_interval_ms = heartbeat_interval_ms
        self._heartbeat_timeout_ms = heartbeat_timeout_ms
        self._purge_interval_ms = purge_interval_ms
        self._sockets = SocketRegistry()
        self._listeners: dict[str, list[Listener]] = {}
        self._inflight: set[asyncio.Future[Any]] = set()
        self._purge_timer: Cancelable | None = None
        self._closed = False
        self.warned_unauthenticated = False

        self._drivers: list[PushDriver] = list(drivers or [])
        self._vapid_public_key: str | None = None
        if vapid is not None:
            from .drivers.webpush import WebPushDriver

            self._vapid_public_key = vapid.public_key
            self._drivers.append(WebPushDriver(vapid))
        if apns is not None:
            from .drivers.apns import ApnsDriver

            self._drivers.append(ApnsDriver(apns, now=self._now))

        self._collapser = BurstCollapser(self._on_collapsed, collapse_formatter, self._scheduler)

    # ------------------------------------------------------------------ events

    def on(self, event: EventName, listener: Listener) -> Callable[[], None]:
        """Subscribes to an engine event; returns an unsubscribe function."""
        listeners = self._listeners.setdefault(event, [])
        listeners.append(listener)

        def off() -> None:
            if listener in listeners:
                listeners.remove(listener)

        return off

    def _emit(self, event: EventName, payload: dict[str, Any]) -> None:
        for listener in list(self._listeners.get(event, ())):
            try:
                listener(payload)
            except Exception:
                self.logger.exception("listener for %r raised", event)

    def _report_error(self, error: BaseException, context: str) -> None:
        self.logger.error("%s: %s", context, error)
        self._emit("error", {"error": error, "context": context})

    # ---------------------------------------------------------------- devices

    async def register_device(self, body: Any, identity: ClientIdentity | None) -> DeviceRegistration:
        """Handles a ``POST /devices/register`` body. ``identity`` is None in unauthenticated mode."""
        self._assert_open()
        self._ensure_started()
        request = validate_register(body)
        tenant_id = request["tenant_id"]
        if identity is not None:
            if identity.user_id != request["user_id"]:
                raise TingPingError(403, "FORBIDDEN", "user_id does not match the authenticated user")
            if identity.tenant_id is not None and tenant_id is not None and identity.tenant_id != tenant_id:
                raise TingPingError(403, "FORBIDDEN", "tenant_id does not match the authenticated tenant")
            tenant_id = tenant_id if tenant_id is not None else identity.tenant_id
        record = DeviceRegistration(
            user_id=request["user_id"],
            tenant_id=tenant_id,
            platform=request["platform"],
            token=request["token"],
            subscription=request["subscription"],
            topics=request["topics"],
            device_meta=request["device_meta"],
            encryption_key=request["encryption_key"],
            updated_at=self._now(),
        )
        await self.storage.save_device(record)
        # A token that changed owner must not keep the previous owner's sockets open.
        for session in self._sockets.sessions_for(record.token):
            if session.user_id != record.user_id:
                session.close(CloseCode.FORBIDDEN, "FORBIDDEN")
        return record

    async def unregister_device(self, body: Any, identity: ClientIdentity | None) -> None:
        """Handles a ``POST /devices/unregister`` body."""
        self._assert_open()
        token = validate_unregister(body)["token"]
        if identity is not None:
            owned = await self.storage.get_devices_by_user_id(identity.user_id)
            if not any(device.token == token for device in owned):
                return
        await self.storage.remove_device(token)
        await self._offline.clear(token)
        self._sockets.close_device(token, CloseCode.NORMAL, "UNREGISTERED")

    def get_vapid_public_key(self) -> str | None:
        return self._vapid_public_key

    # --------------------------------------------------------------- dispatch

    async def handle_dispatch_request(self, headers: Mapping[str, str], raw_body: bytes) -> dict[str, str]:
        """Verifies HMAC over the raw bytes, then accepts the event (PROTOCOL.md §3.1)."""
        self._assert_open()
        if len(raw_body) > MAX_BODY_BYTES:
            raise TingPingError(413, "PAYLOAD_TOO_LARGE", f"body exceeds {MAX_BODY_BYTES} bytes")
        api_key = await verify_signed_request(headers, raw_body, self._resolve_secret, self._now(), self._tolerance_ms)
        return await self.dispatch(parse_json_body(raw_body), api_key)

    async def dispatch(self, body: Any, api_key: str | None = None) -> dict[str, str]:
        """Accepts an already-authenticated dispatch body (wire format)."""
        self._assert_open()
        self._ensure_started()
        request = validate_dispatch(body)
        duplicate = self._idempotency.check_and_remember(f"{api_key or ''}\x00{request['id']}", self._now())
        self._emit("accepted", {"event_id": request["id"], "api_key": api_key, "duplicate": duplicate})
        if duplicate:
            return {"status": "duplicate", "event_id": request["id"]}
        self._collapser.submit(request)
        return {"status": "accepted", "event_id": request["id"]}

    async def send(self, **kwargs: Any) -> dict[str, str]:
        """Sends from trusted server code with producer-style keywords (``user_id=``, ``title=``, …)."""
        return await self.dispatch(build_dispatch_body(lambda: new_event_id(self._now()), **kwargs))

    async def resolve_audience(self, target: DispatchTarget) -> list[DeviceRegistration]:
        """The most selective lookup, filtered by the remaining fields (PROTOCOL.md §7.1)."""
        user_id, tenant_id, topic = target["user_id"], target["tenant_id"], target["topic"]
        if user_id is not None:
            candidates = await self.storage.get_devices_by_user_id(user_id)
        elif tenant_id is not None:
            candidates = await self.storage.get_devices_by_tenant_id(tenant_id)
        elif topic is not None:
            candidates = await self.storage.get_devices_by_topic(topic)
        else:
            return []
        seen: set[str] = set()
        out: list[DeviceRegistration] = []
        for device in candidates:
            if user_id is not None and device.user_id != user_id:
                continue
            if tenant_id is not None and device.tenant_id != tenant_id:
                continue
            if topic is not None and topic not in device.topics:
                continue
            if device.token in seen:
                continue
            seen.add(device.token)
            out.append(device)
        return out

    def _on_collapsed(self, message: CollapsedMessage) -> None:
        self._track(self._deliver(message))

    async def _deliver(self, message: CollapsedMessage) -> None:
        dispatch = message.dispatch
        try:
            devices = await self.resolve_audience(dispatch["target"])
        except Exception as error:  # noqa: BLE001 - one event must not break the engine
            self._report_error(error, f"storage lookup failed for event {dispatch['id']}")
            return
        if not devices:
            self.logger.debug("no devices matched event %s", dispatch["id"])
            return
        timestamp = self._now()
        frame = build_notification_frame(dispatch, new_message_id(timestamp), timestamp, message.collapsed_count)
        await asyncio.gather(*(self._deliver_to_device(device, frame, dispatch) for device in devices))

    async def _deliver_to_device(
        self, device: DeviceRegistration, frame: NotificationFrame, dispatch: DispatchRequest
    ) -> None:
        options = dispatch["options"]
        ttl = options["ttl_seconds"]
        message_id = frame["message_id"]
        token = device.token
        try:
            if ttl > 0:
                await self._offline.append(
                    token, BufferedFrame(message_id, frame, frame["timestamp"] + ttl * 1000, device.user_id)
                )
            sessions = [s for s in self._sockets.sessions_for(token) if s.user_id == device.user_id]
            if sessions:
                sent = False
                for session in sessions:
                    sent = session.send(frame) or sent
                if sent:
                    self._emit("delivered", {"message_id": message_id, "token": token, "channel": "websocket"})
                    return
            driver = next((d for d in self._drivers if d.supports(device)), None)
            if driver is None:
                if ttl > 0:
                    self._emit("buffered", {"message_id": message_id, "token": token})
                return
            context = PushContext(ttl, options["priority"], options["collapse_key"])
            try:
                result = await driver.send(device, frame, context)
            except Exception as error:  # noqa: BLE001 - a driver bug is a failed delivery
                result = DriverResult.failed("driver raised", error)
            if result.status == "delivered":
                if ttl > 0:
                    await self._offline.remove(token, message_id)
                self._emit("delivered", {"message_id": message_id, "token": token, "channel": driver.name})
            elif result.status == "wakeup":
                self._emit("delivered", {"message_id": message_id, "token": token, "channel": f"{driver.name}:wakeup"})
                if ttl > 0:
                    self._emit("buffered", {"message_id": message_id, "token": token})
            elif result.status == "gone":
                await self.storage.remove_device(token)
                await self._offline.clear(token)
                self._emit("pruned", {"token": token, "reason": result.reason or "gone"})
            else:
                self.logger.warning("%s delivery to %s failed: %s", driver.name, token, result.reason)
                if ttl > 0:
                    self._emit("buffered", {"message_id": message_id, "token": token})
        except Exception as error:  # noqa: BLE001 - isolate devices from each other
            self._report_error(error, f"delivery to {token} failed")

    # ------------------------------------------------------------- websockets

    async def accept_connection(
        self,
        transport: SocketTransport,
        user_id: str | None,
        device_id: str | None,
        identity: ClientIdentity | None,
    ) -> SocketSession | None:
        """Runs the handshake rules of PROTOCOL.md §6.1 on an accepted WebSocket.

        Returns the session, or None after closing the transport with the right code.
        Feed it incoming text with :meth:`handle_client_message` and report the end
        with :meth:`connection_closed`.
        """
        if self._closed:
            await _close_quietly(transport, CloseCode.GOING_AWAY, "GOING_AWAY")
            return None
        if not user_id or not device_id:
            await _close_quietly(transport, CloseCode.BAD_REQUEST, "BAD_REQUEST")
            return None
        if identity is not None and identity.user_id != user_id:
            await _close_quietly(transport, CloseCode.FORBIDDEN, "FORBIDDEN")
            return None
        self._ensure_started()
        try:
            devices = await self.storage.get_devices_by_user_id(user_id)
        except Exception as error:  # noqa: BLE001 - reported, then the socket is closed
            self._report_error(error, "storage lookup failed during WebSocket handshake")
            await _close_quietly(transport, CloseCode.INTERNAL_ERROR, "INTERNAL_ERROR")
            return None
        if not any(d.token == device_id and d.user_id == user_id for d in devices):
            await _close_quietly(transport, CloseCode.DEVICE_NOT_REGISTERED, "DEVICE_NOT_REGISTERED")
            return None

        session = SocketSession(user_id, device_id, transport)
        self._arm_heartbeat(session)
        self._sockets.add(session)
        session.send(ready_frame(device_id, self._heartbeat_interval_ms, self._now()))
        self._emit("connected", {"user_id": user_id, "device_id": device_id})
        try:
            for entry in await self._offline.list(device_id, self._now()):
                if entry.user_id is not None and entry.user_id != user_id:
                    await self._offline.remove(device_id, entry.message_id)
                    continue
                session.send(entry.frame)
        except Exception as error:  # noqa: BLE001 - the session stays usable
            self._report_error(error, f"flushing buffered frames for {device_id} failed")
        return session

    def _arm_heartbeat(self, session: SocketSession) -> None:
        if session.heartbeat is not None:
            session.heartbeat.cancel()
        session.heartbeat = self._scheduler.call_later(
            self._heartbeat_timeout_ms, lambda: session.close(CloseCode.HEARTBEAT_TIMEOUT, "HEARTBEAT_TIMEOUT")
        )

    def handle_client_message(self, session: SocketSession, text: str | None) -> None:
        """Processes one client frame (``None`` for a binary frame)."""
        if not session.is_open:
            return
        self._arm_heartbeat(session)
        try:
            frame = parse_client_frame(text)
        except ClientFrameError as error:
            session.send(error_frame("INVALID_FRAME", str(error)))
            return
        if frame["type"] == "PING":
            session.send(PONG_FRAME)
            return
        self._track(self._ack(session.device_id, frame["message_id"]))

    async def _ack(self, device_id: str, message_id: str) -> None:
        if await self._offline.remove(device_id, message_id):
            self._emit("acked", {"message_id": message_id, "token": device_id})

    def connection_closed(self, session: SocketSession, code: int) -> None:
        """The WebSocket ended (either side). Idempotent."""
        session.mark_closed()
        if self._sockets.remove(session):
            self._emit("disconnected", {"user_id": session.user_id, "device_id": session.device_id, "code": code})

    def is_connected(self, token: str) -> bool:
        return self._sockets.is_connected(token)

    # -------------------------------------------------------------- lifecycle

    def _ensure_started(self) -> None:
        if self._purge_timer is None and not self._closed:
            self._purge_timer = self._scheduler.call_later(self._purge_interval_ms, self._purge_tick)

    def _purge_tick(self) -> None:
        self._purge_timer = None
        if self._closed:
            return
        self._track(self._purge_expired())
        self._ensure_started()

    async def _purge_expired(self) -> None:
        dropped = await self._offline.purge_expired(self._now())
        if dropped:
            self.logger.debug("purged %d expired frames", dropped)

    def _track(self, coro: Coroutine[Any, Any, None]) -> None:
        task = asyncio.ensure_future(coro)
        self._inflight.add(task)

        def done(t: asyncio.Future[Any]) -> None:
            self._inflight.discard(t)
            if not t.cancelled() and t.exception() is not None:
                error = t.exception()
                assert error is not None
                self._report_error(error, "background task failed")

        task.add_done_callback(done)

    async def idle(self) -> None:
        """Returns once every in-flight delivery, ACK and purge has settled."""
        while self._inflight:
            await asyncio.gather(*list(self._inflight), return_exceptions=True)

    async def stats(self) -> EngineStats:
        return EngineStats(
            connected_devices=self._sockets.device_count,
            sessions=self._sockets.session_count,
            pending_collapse_buckets=self._collapser.pending_buckets,
            buffered_frames=await self._offline.count(),
        )

    @property
    def is_closed(self) -> bool:
        return self._closed

    async def close(self) -> None:
        """Flushes open collapse windows, waits for deliveries, closes sockets with 1001
        and releases driver connections."""
        if self._closed:
            return
        if self._purge_timer is not None:
            self._purge_timer.cancel()
            self._purge_timer = None
        self._collapser.flush_all()
        self._closed = True
        await self.idle()
        sessions = self._sockets.all_sessions()
        self._sockets.close_all(CloseCode.GOING_AWAY, "GOING_AWAY")
        await asyncio.gather(*(s.wait_closed() for s in sessions), return_exceptions=True)
        await asyncio.gather(*(d.close() for d in self._drivers), return_exceptions=True)

    def _assert_open(self) -> None:
        if self._closed:
            raise TingPingError(503, "SHUTTING_DOWN", "engine is shutting down")


async def _close_quietly(transport: SocketTransport, code: int, reason: str) -> None:
    with contextlib.suppress(Exception):  # the peer may already be gone
        await transport.close(code, reason)


async def maybe_await(value: Any) -> Any:
    """Awaits ``value`` if it is awaitable (sync or async hooks)."""
    return await value if inspect.isawaitable(value) else value


__all__ = ["EngineStats", "EventName", "Listener", "TingPingEngine", "maybe_await"]
