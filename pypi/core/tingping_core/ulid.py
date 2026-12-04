"""ULID message and event ids (PROTOCOL.md §9)."""

from __future__ import annotations

import os
import time

_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
_MAX_TIME = 2**48 - 1


def _encode(value: int, length: int) -> str:
    out = []
    for _ in range(length):
        out.append(_CROCKFORD[value & 31])
        value >>= 5
    return "".join(reversed(out))


def encode_ulid(time_ms: int, randomness: bytes) -> str:
    if isinstance(time_ms, bool) or not isinstance(time_ms, int) or not 0 <= time_ms <= _MAX_TIME:
        raise ValueError("ULID time must be an integer between 0 and 2^48 - 1")
    if len(randomness) != 10:
        raise ValueError("ULID randomness must be exactly 10 bytes")
    return _encode(time_ms, 10) + _encode(int.from_bytes(randomness, "big"), 16)


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def ulid(time_ms: int | None = None) -> str:
    return encode_ulid(now_ms() if time_ms is None else time_ms, os.urandom(10))


def new_message_id(time_ms: int | None = None) -> str:
    return f"msg_{ulid(time_ms)}"


def new_event_id(time_ms: int | None = None) -> str:
    return f"evt_{ulid(time_ms)}"
