"""Producer event-id de-duplication (PROTOCOL.md §7.5)."""

from __future__ import annotations

from collections import OrderedDict

from .protocol import IDEMPOTENCY_MAX_ENTRIES, IDEMPOTENCY_WINDOW_MS


class IdempotencyCache:
    """Remembers accepted keys for ``window_ms``, keeping at most ``max_entries``."""

    def __init__(self, window_ms: int = IDEMPOTENCY_WINDOW_MS, max_entries: int = IDEMPOTENCY_MAX_ENTRIES) -> None:
        self._window = window_ms
        self._max = max_entries
        self._seen: OrderedDict[str, int] = OrderedDict()

    def check_and_remember(self, key: str, now: int) -> bool:
        """True if ``key`` was seen within the window; otherwise records it."""
        self._evict_expired(now)
        accepted_at = self._seen.get(key)
        if accepted_at is not None and now - accepted_at < self._window:
            return True
        self._seen.pop(key, None)
        self._seen[key] = now
        while len(self._seen) > self._max:
            self._seen.popitem(last=False)
        return False

    def __len__(self) -> int:
        return len(self._seen)

    def _evict_expired(self, now: int) -> None:
        while self._seen:
            key, accepted_at = next(iter(self._seen.items()))
            if now - accepted_at < self._window:
                break
            del self._seen[key]
