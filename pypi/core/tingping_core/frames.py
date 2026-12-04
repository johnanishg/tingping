"""Server → client frames and push payload fitting (PROTOCOL.md §6.2, §7.3)."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal, TypedDict

from .jsonutil import byte_length
from .validation import DispatchRequest, NotificationPayload


class NotificationFrame(TypedDict):
    type: Literal["NOTIFICATION"]
    message_id: str
    event_id: str
    collapse_key: str | None
    collapsed_count: int
    notification: NotificationPayload | None
    data: dict[str, Any]
    timestamp: int


def build_notification_frame(
    dispatch: DispatchRequest, message_id: str, timestamp: int, collapsed_count: int
) -> NotificationFrame:
    notification = dispatch["notification"]
    return {
        "type": "NOTIFICATION",
        "message_id": message_id,
        "event_id": dispatch["id"],
        "collapse_key": dispatch["options"]["collapse_key"],
        "collapsed_count": collapsed_count,
        "notification": None
        if notification is None
        else {
            "title": notification["title"],
            "body": notification["body"],
            "icon": notification["icon"],
            "click_action": notification["click_action"],
        },
        "data": dispatch["data"],
        "timestamp": timestamp,
    }


def ready_frame(device_id: str, heartbeat_interval_ms: int, server_time: int) -> dict[str, Any]:
    return {
        "type": "READY",
        "device_id": device_id,
        "heartbeat_interval_ms": heartbeat_interval_ms,
        "server_time": server_time,
    }


PONG_FRAME: dict[str, Any] = {"type": "PONG"}


def error_frame(code: str, message: str) -> dict[str, Any]:
    return {"type": "ERROR", "code": code, "message": message}


_TITLE_FALLBACK_CODE_POINTS = 64


def truncate_frame(frame: NotificationFrame, level: int) -> dict[str, Any]:
    """Applies truncation level 1–4 (PROTOCOL.md §7.3). Level 0 returns the frame."""
    if level <= 0:
        return dict(frame)
    reduced: dict[str, Any] = {**frame, "data": {}, "truncated": True}
    notification = reduced["notification"]
    if notification is not None and level >= 2:
        n = {**notification, "body": ""}
        if level >= 3:
            n["icon"] = None
            n["click_action"] = None
        if level >= 4:
            n["title"] = n["title"][:_TITLE_FALLBACK_CODE_POINTS]
        reduced["notification"] = n
    return reduced


@dataclass(frozen=True)
class FittedPayload:
    frame: dict[str, Any]
    payload: str
    level: int


def fit_payload(frame: NotificationFrame, encode: Callable[[dict[str, Any]], str], limit_bytes: int) -> FittedPayload:
    """Encodes ``frame``, truncating progressively until it fits ``limit_bytes`` of UTF-8."""
    last: FittedPayload | None = None
    for level in range(5):
        candidate = truncate_frame(frame, level)
        payload = encode(candidate)
        last = FittedPayload(candidate, payload, level)
        if byte_length(payload) <= limit_bytes:
            return last
    assert last is not None
    return last  # level 4 always fits real payloads (title ≤ 64 code points)
