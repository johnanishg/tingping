"""tingping-core: the self-hosted push notification server for Python (FastAPI).

    from tingping_core import TingPingEngine, InMemoryStorageAdapter, create_router

    engine = TingPingEngine(InMemoryStorageAdapter(), producer_secrets={"tp_live_key": "secret"})
    app.include_router(create_router(engine, authenticate=my_auth))

See PROTOCOL.md in the repository for the wire protocol shared with the npm packages.
"""

from .adapter import InMemoryStorageAdapter, PushStorageAdapter
from .collapse import BurstCollapser, CollapsedMessage, CollapseFormatter, collapse_bucket_key
from .drivers.base import DriverResult, PushContext, PushDriver
from .drivers.socket import SocketRegistry, SocketSession, SocketTransport
from .encryption import generate_encryption_key, open_payload, seal_payload
from .engine import EngineStats, TingPingEngine
from .errors import TingPingError
from .frames import (
    PONG_FRAME,
    FittedPayload,
    NotificationFrame,
    build_notification_frame,
    error_frame,
    fit_payload,
    ready_frame,
    truncate_frame,
)
from .hmac_auth import compute_signature, verify_signed_request
from .idempotency import IdempotencyCache
from .jsonutil import dumps, js_number, parse_json_body
from .models import ClientIdentity, DeviceRegistration
from .offline_store import BufferedFrame, InMemoryOfflineStore, OfflineStore
from .protocol import PLATFORMS, CloseCode, Platform, Priority
from .router import Authenticate, AuthRequest, create_app, create_router
from .scheduler import AsyncioScheduler, ManualScheduler, Scheduler
from .send_input import build_dispatch_body
from .ulid import encode_ulid, new_event_id, new_message_id, ulid
from .validation import (
    DispatchRequest,
    parse_client_frame,
    validate_dispatch,
    validate_register,
    validate_unregister,
)

__version__ = "0.1.0"

_APNS_NAMES = (
    "ApnsConfig",
    "ApnsDriver",
    "apns_collapse_id",
    "build_apns_request",
    "create_apns_jwt",
    "is_apns_device_token",
)


def __getattr__(name: str) -> object:
    # Drivers with optional dependencies load on first use.
    if name in ("VapidConfig", "WebPushDriver", "generate_vapid_keys"):
        from .drivers import webpush

        return getattr(webpush, name)
    if name in _APNS_NAMES:
        from .drivers import apns

        return getattr(apns, name)
    raise AttributeError(f"module 'tingping_core' has no attribute {name!r}")


__all__ = [
    "PLATFORMS",
    "PONG_FRAME",
    "AsyncioScheduler",
    "AuthRequest",
    "Authenticate",
    "BufferedFrame",
    "BurstCollapser",
    "ClientIdentity",
    "CloseCode",
    "CollapseFormatter",
    "CollapsedMessage",
    "DeviceRegistration",
    "DispatchRequest",
    "DriverResult",
    "EngineStats",
    "FittedPayload",
    "IdempotencyCache",
    "InMemoryOfflineStore",
    "InMemoryStorageAdapter",
    "ManualScheduler",
    "NotificationFrame",
    "OfflineStore",
    "Platform",
    "Priority",
    "PushContext",
    "PushDriver",
    "PushStorageAdapter",
    "Scheduler",
    "SocketRegistry",
    "SocketSession",
    "SocketTransport",
    "TingPingEngine",
    "TingPingError",
    "__version__",
    "build_dispatch_body",
    "build_notification_frame",
    "collapse_bucket_key",
    "compute_signature",
    "create_app",
    "create_router",
    "dumps",
    "encode_ulid",
    "error_frame",
    "fit_payload",
    "generate_encryption_key",
    "js_number",
    "new_event_id",
    "new_message_id",
    "open_payload",
    "parse_client_frame",
    "parse_json_body",
    "ready_frame",
    "seal_payload",
    "truncate_frame",
    "ulid",
    "validate_dispatch",
    "validate_register",
    "validate_unregister",
    "verify_signed_request",
]
