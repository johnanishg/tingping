"""Validation and normalization of every protocol body (PROTOCOL.md §4).

The rules mirror the TypeScript implementation exactly and are exercised by the
shared fixtures in tests/contract/*_validation.json.
"""

from __future__ import annotations

import math
import re
from typing import Any, Literal, TypedDict, Union

from .errors import TingPingError, validation_error
from .jsonutil import dumps, loads
from .protocol import (
    DEFAULT_COLLAPSE_WINDOW_MS,
    DEFAULT_TTL_SECONDS,
    MAX_COLLAPSE_WINDOW_MS,
    MAX_TTL_SECONDS,
    PLATFORMS,
    Platform,
    Priority,
)


class WebPushSubscription(TypedDict):
    endpoint: str
    keys: dict[str, str]


class RegisterRequest(TypedDict):
    user_id: str
    tenant_id: str | None
    platform: Platform
    token: str
    subscription: WebPushSubscription | None
    topics: list[str]
    device_meta: dict[str, Any]
    encryption_key: str | None


class UnregisterRequest(TypedDict):
    token: str


class DispatchTarget(TypedDict):
    user_id: str | None
    tenant_id: str | None
    topic: str | None


class NotificationPayload(TypedDict):
    title: str
    body: str
    icon: str | None
    click_action: str | None


class DispatchOptions(TypedDict):
    collapse_key: str | None
    collapse_window_ms: int
    ttl_seconds: int
    priority: Priority


class DispatchRequest(TypedDict):
    id: str
    target: DispatchTarget
    notification: NotificationPayload | None
    data: dict[str, Any]
    options: DispatchOptions


class PingFrame(TypedDict):
    type: Literal["PING"]


class AckFrame(TypedDict):
    type: Literal["ACK"]
    message_id: str


ClientFrame = Union[PingFrame, AckFrame]

_ENCRYPTION_KEY = re.compile(r"^[A-Za-z0-9+/]{43}=$")
_MAX_TOPICS = 100
_UNBOUNDED = math.inf


def _absent(obj: dict[str, Any], key: str) -> bool:
    return obj.get(key) is None


def _check_string(value: Any, path: str, minimum: int, maximum: float) -> str:
    if not isinstance(value, str):
        raise validation_error(f"{path} must be a string")
    length = len(value)  # code points (PROTOCOL.md §1)
    if length < minimum:
        if minimum == 1:
            raise validation_error(f"{path} must not be empty")
        raise validation_error(f"{path} must be at least {minimum} characters")
    if length > maximum:
        raise validation_error(f"{path} must be at most {int(maximum)} characters")
    return value


def _required_string(obj: dict[str, Any], key: str, path: str, minimum: int, maximum: float) -> str:
    if _absent(obj, key):
        raise validation_error(f"{path} is required")
    return _check_string(obj[key], path, minimum, maximum)


def _optional_string(obj: dict[str, Any], key: str, path: str, minimum: int, maximum: float) -> str | None:
    if _absent(obj, key):
        return None
    return _check_string(obj[key], path, minimum, maximum)


def _optional_integer(obj: dict[str, Any], key: str, path: str, minimum: int, maximum: int) -> int | None:
    if _absent(obj, key):
        return None
    value = obj[key]
    # JSON has one number type: 3000.0 is the integer 3000, true is not a number.
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise validation_error(f"{path} must be an integer")
    if isinstance(value, float):
        if not value.is_integer():
            raise validation_error(f"{path} must be an integer")
        value = int(value)
    if value < minimum or value > maximum:
        raise validation_error(f"{path} must be between {minimum} and {maximum}")
    return value


def _optional_object(obj: dict[str, Any], key: str, path: str) -> dict[str, Any] | None:
    if _absent(obj, key):
        return None
    value = obj[key]
    if not isinstance(value, dict):
        raise validation_error(f"{path} must be an object")
    return value


def _body_object(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise validation_error("body must be a JSON object")
    return value


def validate_register(value: Any) -> RegisterRequest:
    body = _body_object(value)
    user_id = _required_string(body, "user_id", "user_id", 1, 256)
    tenant_id = _optional_string(body, "tenant_id", "tenant_id", 1, 256)

    platform = body.get("platform")
    if not isinstance(platform, str) or platform not in PLATFORMS:
        raise validation_error(f"platform must be one of {', '.join(PLATFORMS)}")

    token = _required_string(body, "token", "token", 1, 4096)

    subscription: WebPushSubscription | None = None
    raw_subscription = _optional_object(body, "subscription", "subscription")
    if raw_subscription is not None:
        if platform != "web":
            raise validation_error("subscription is only valid for platform 'web'")
        endpoint = _required_string(raw_subscription, "endpoint", "subscription.endpoint", 1, _UNBOUNDED)
        if not (endpoint.startswith("https://") or endpoint.startswith("http://")):
            raise validation_error("subscription.endpoint must be an http(s) URL")
        keys = _optional_object(raw_subscription, "keys", "subscription.keys")
        if keys is None:
            raise validation_error("subscription.keys is required")
        subscription = {
            "endpoint": endpoint,
            "keys": {
                "p256dh": _required_string(keys, "p256dh", "subscription.keys.p256dh", 1, _UNBOUNDED),
                "auth": _required_string(keys, "auth", "subscription.keys.auth", 1, _UNBOUNDED),
            },
        }

    topics: list[str] = []
    raw_topics = body.get("topics")
    if raw_topics is not None:
        if not isinstance(raw_topics, list):
            raise validation_error("topics must be an array of strings")
        if len(raw_topics) > _MAX_TOPICS:
            raise validation_error(f"topics must contain at most {_MAX_TOPICS} entries")
        for index, topic in enumerate(raw_topics):
            checked = _check_string(topic, f"topics[{index}]", 1, 128)
            if checked not in topics:
                topics.append(checked)

    device_meta = _optional_object(body, "device_meta", "device_meta") or {}

    encryption_key = _optional_string(body, "encryption_key", "encryption_key", 1, 64)
    if encryption_key is not None and _ENCRYPTION_KEY.match(encryption_key) is None:
        raise validation_error("encryption_key must be standard base64 of exactly 32 bytes")

    return {
        "user_id": user_id,
        "tenant_id": tenant_id,
        "platform": platform,  # type: ignore[typeddict-item]  # checked against PLATFORMS above
        "token": token,
        "subscription": subscription,
        "topics": topics,
        "device_meta": device_meta,
        "encryption_key": encryption_key,
    }


def validate_unregister(value: Any) -> UnregisterRequest:
    body = _body_object(value)
    return {"token": _required_string(body, "token", "token", 1, 4096)}


def validate_dispatch(value: Any) -> DispatchRequest:
    body = _body_object(value)
    event_id = _required_string(body, "id", "id", 1, 128)

    raw_target = body.get("target")
    if raw_target is None:
        raise validation_error("target is required")
    if not isinstance(raw_target, dict):
        raise validation_error("target must be an object")
    target: DispatchTarget = {
        "user_id": _optional_string(raw_target, "user_id", "target.user_id", 1, 256),
        "tenant_id": _optional_string(raw_target, "tenant_id", "target.tenant_id", 1, 256),
        "topic": _optional_string(raw_target, "topic", "target.topic", 1, 256),
    }
    if target["user_id"] is None and target["tenant_id"] is None and target["topic"] is None:
        raise validation_error("target must set at least one of user_id, tenant_id, topic")

    notification: NotificationPayload | None = None
    raw_notification = _optional_object(body, "notification", "notification")
    if raw_notification is not None:
        notification = {
            "title": _required_string(raw_notification, "title", "notification.title", 1, 512),
            "body": _optional_string(raw_notification, "body", "notification.body", 0, 4096) or "",
            "icon": _optional_string(raw_notification, "icon", "notification.icon", 0, 2048),
            "click_action": _optional_string(raw_notification, "click_action", "notification.click_action", 0, 2048),
        }

    data = _optional_object(body, "data", "data") or {}
    if notification is None and len(data) == 0:
        raise validation_error("dispatch must contain a notification or non-empty data")

    raw_options = _optional_object(body, "options", "options") or {}
    collapse_key = _optional_string(raw_options, "collapse_key", "options.collapse_key", 1, 128)
    collapse_window = _optional_integer(
        raw_options, "collapse_window_ms", "options.collapse_window_ms", 0, MAX_COLLAPSE_WINDOW_MS
    )
    ttl = _optional_integer(raw_options, "ttl_seconds", "options.ttl_seconds", 0, MAX_TTL_SECONDS)
    priority: Priority = "normal"
    raw_priority = raw_options.get("priority")
    if raw_priority is not None:
        if raw_priority not in ("high", "normal"):
            raise validation_error("options.priority must be 'high' or 'normal'")
        priority = raw_priority

    options: DispatchOptions = {
        "collapse_key": collapse_key,
        "collapse_window_ms": 0
        if collapse_key is None
        else (collapse_window if collapse_window is not None else DEFAULT_COLLAPSE_WINDOW_MS),
        "ttl_seconds": ttl if ttl is not None else DEFAULT_TTL_SECONDS,
        "priority": priority,
    }
    return {"id": event_id, "target": target, "notification": notification, "data": data, "options": options}


class ClientFrameError(ValueError):
    """A client frame that cannot be accepted (answered with an ERROR frame)."""


def parse_client_frame(raw: str | None) -> ClientFrame:
    """Parses a client → server WebSocket frame (PROTOCOL.md §6.2, §6.4)."""
    if raw is None:
        raise ClientFrameError("binary frames are not supported")
    try:
        value = loads(raw)
    except (ValueError, RecursionError):
        raise ClientFrameError("frame is not valid JSON") from None
    if not isinstance(value, dict):
        raise ClientFrameError("frame must be a JSON object")
    frame_type = value.get("type")
    if frame_type == "PING":
        return {"type": "PING"}
    if frame_type == "ACK":
        message_id = value.get("message_id")
        if not isinstance(message_id, str) or message_id == "":
            raise ClientFrameError("ACK requires a non-empty message_id")
        return {"type": "ACK", "message_id": message_id}
    shown = dumps(frame_type) if "type" in value else "undefined"
    raise ClientFrameError(f"unknown frame type {shown}")


__all__ = [
    "AckFrame",
    "ClientFrame",
    "ClientFrameError",
    "DispatchOptions",
    "DispatchRequest",
    "DispatchTarget",
    "NotificationPayload",
    "PingFrame",
    "RegisterRequest",
    "TingPingError",
    "UnregisterRequest",
    "WebPushSubscription",
    "parse_client_frame",
    "validate_dispatch",
    "validate_register",
    "validate_unregister",
]
