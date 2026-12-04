"""Burst collapse (PROTOCOL.md §7.6): one delivery per collapse_key + target per window."""

from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any

from .scheduler import AsyncioScheduler, Cancelable, Scheduler
from .validation import DispatchRequest, NotificationPayload


@dataclass
class CollapsedMessage:
    #: The latest event, with merged priority (and formatter output, if any).
    dispatch: DispatchRequest
    #: How many events were merged (≥ 1).
    collapsed_count: int


#: Overrides "latest event wins": receives the merged events oldest-first (at most
#: the last 1000) and the count; returns ``(notification, data)``.
CollapseFormatter = Callable[[Sequence[DispatchRequest], int], "tuple[NotificationPayload | None, dict[str, Any]]"]

_MAX_RETAINED_EVENTS = 1000


def collapse_bucket_key(dispatch: DispatchRequest) -> str:
    target = dispatch["target"]
    return json.dumps(
        [dispatch["options"]["collapse_key"], target["user_id"], target["tenant_id"], target["topic"]],
        ensure_ascii=False,
    )


@dataclass
class _Bucket:
    latest: DispatchRequest
    count: int
    priority: str
    timer: Cancelable
    events: list[DispatchRequest] = field(default_factory=list)


class BurstCollapser:
    def __init__(
        self,
        on_flush: Callable[[CollapsedMessage], None],
        formatter: CollapseFormatter | None = None,
        scheduler: Scheduler | None = None,
    ) -> None:
        self._on_flush = on_flush
        self._formatter = formatter
        self._scheduler: Scheduler = scheduler or AsyncioScheduler()
        self._buckets: dict[str, _Bucket] = {}

    def submit(self, dispatch: DispatchRequest) -> None:
        key = dispatch["options"]["collapse_key"]
        window = dispatch["options"]["collapse_window_ms"]
        if key is None or window <= 0:
            self._on_flush(CollapsedMessage(dispatch, 1))
            return
        bucket_key = collapse_bucket_key(dispatch)
        bucket = self._buckets.get(bucket_key)
        if bucket is not None:
            bucket.latest = dispatch
            bucket.count += 1
            if dispatch["options"]["priority"] == "high":
                bucket.priority = "high"
            if self._formatter is not None:
                bucket.events.append(dispatch)
                if len(bucket.events) > _MAX_RETAINED_EVENTS:
                    bucket.events.pop(0)
            return
        timer = self._scheduler.call_later(window, lambda: self._flush_bucket(bucket_key))
        self._buckets[bucket_key] = _Bucket(
            latest=dispatch,
            count=1,
            priority=dispatch["options"]["priority"],
            timer=timer,
            events=[dispatch] if self._formatter is not None else [],
        )

    def flush_all(self) -> None:
        for key in list(self._buckets):
            self._flush_bucket(key)

    @property
    def pending_buckets(self) -> int:
        return len(self._buckets)

    def _flush_bucket(self, bucket_key: str) -> None:
        bucket = self._buckets.pop(bucket_key, None)
        if bucket is None:
            return
        bucket.timer.cancel()
        latest = bucket.latest
        notification = latest["notification"]
        data = latest["data"]
        if self._formatter is not None:
            notification, data = self._formatter(bucket.events, bucket.count)
        merged: DispatchRequest = {
            **latest,
            "notification": notification,
            "data": data,
            "options": {**latest["options"], "priority": "high" if bucket.priority == "high" else "normal"},
        }
        self._on_flush(CollapsedMessage(merged, bucket.count))
