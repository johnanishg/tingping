"""Jittered exponential backoff and Retry-After parsing (PROTOCOL.md §4.5, §7.4)."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from email.utils import parsedate_to_datetime


@dataclass(frozen=True)
class BackoffConfig:
    initial_ms: int = 1_000
    multiplier: float = 2
    max_ms: int = 60_000
    #: Fraction of the delay to jitter by, in both directions.
    jitter: float = 0.2


PRODUCER_BACKOFF = BackoffConfig()


def backoff_delay(attempt: int, config: BackoffConfig = PRODUCER_BACKOFF, r: float = 0.5) -> int:
    """Delay before retry number ``attempt`` (1-based):

    base  = min(max, initial * multiplier ** (attempt - 1))
    delay = floor(min(max, base * (1 + jitter * (2r - 1))))
    """
    n = max(1, math.floor(attempt))
    base = min(config.max_ms, config.initial_ms * config.multiplier ** (n - 1))
    return math.floor(min(config.max_ms, base * (1 + config.jitter * (2 * r - 1))))


_DIGITS = re.compile(r"^[0-9]+$")


def parse_retry_after(value: str | None, now_ms: int) -> int | None:
    """A ``Retry-After`` header (delta seconds or HTTP date) in milliseconds, or None."""
    if value is None or value.strip() == "":
        return None
    trimmed = value.strip()
    if _DIGITS.match(trimmed):
        return int(trimmed) * 1000
    try:
        when = parsedate_to_datetime(trimmed)
    except (TypeError, ValueError, IndexError):
        return None
    if when.tzinfo is None:
        return None
    return max(0, math.floor(when.timestamp() * 1000) - now_ms)
