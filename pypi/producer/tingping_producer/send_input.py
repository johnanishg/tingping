"""Flat keyword arguments → ``POST /dispatch`` body (tests/contract/producer_cases.json)."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any


def build_dispatch_body(
    new_id: Callable[[], str],
    *,
    event_id: str | None = None,
    user_id: str | None = None,
    tenant_id: str | None = None,
    topic: str | None = None,
    title: str | None = None,
    body: str | None = None,
    icon: str | None = None,
    click_action: str | None = None,
    data: dict[str, Any] | None = None,
    collapse_key: str | None = None,
    collapse_window_ms: int | None = None,
    ttl_seconds: int | None = None,
    priority: str | None = None,
) -> dict[str, Any]:
    target = {"user_id": user_id, "tenant_id": tenant_id, "topic": topic}
    if user_id is None and tenant_id is None and topic is None:
        raise ValueError("one of user_id, tenant_id or topic is required")
    has_data = bool(data)
    if title is None:
        if body is not None or icon is not None or click_action is not None:
            raise ValueError("body, icon and click_action require a title")
        if not has_data:
            raise ValueError("a title or non-empty data is required")
    if priority is not None and priority not in ("high", "normal"):
        raise ValueError("priority must be 'high' or 'normal'")

    out: dict[str, Any] = {"id": event_id if event_id is not None else new_id(), "target": target}
    if title is not None:
        notification: dict[str, Any] = {"title": title}
        if body is not None:
            notification["body"] = body
        if icon is not None:
            notification["icon"] = icon
        if click_action is not None:
            notification["click_action"] = click_action
        out["notification"] = notification
    out["data"] = data if data is not None else {}
    options: dict[str, Any] = {}
    if collapse_key is not None:
        options["collapse_key"] = collapse_key
    if collapse_window_ms is not None:
        options["collapse_window_ms"] = collapse_window_ms
    if ttl_seconds is not None:
        options["ttl_seconds"] = ttl_seconds
    if priority is not None:
        options["priority"] = priority
    if options:
        out["options"] = options
    return out
