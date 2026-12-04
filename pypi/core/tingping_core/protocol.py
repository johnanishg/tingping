"""Wire-protocol constants shared by every tingping implementation (PROTOCOL.md)."""

from __future__ import annotations

from typing import Final, Literal

Platform = Literal["web", "ios", "android"]
PLATFORMS: Final[tuple[str, ...]] = ("web", "ios", "android")

Priority = Literal["high", "normal"]

ErrorCode = Literal[
    "INVALID_JSON",
    "VALIDATION_ERROR",
    "MISSING_AUTH_HEADERS",
    "INVALID_TIMESTAMP",
    "TIMESTAMP_OUT_OF_WINDOW",
    "UNKNOWN_API_KEY",
    "INVALID_SIGNATURE",
    "UNAUTHENTICATED",
    "FORBIDDEN",
    "NOT_FOUND",
    "NOT_CONFIGURED",
    "METHOD_NOT_ALLOWED",
    "PAYLOAD_TOO_LARGE",
    "UPGRADE_REQUIRED",
    "INTERNAL_ERROR",
    "SHUTTING_DOWN",
]


class CloseCode:
    """WebSocket application close codes (PROTOCOL.md §6.1)."""

    NORMAL: Final = 1000
    GOING_AWAY: Final = 1001
    INTERNAL_ERROR: Final = 1011
    BAD_REQUEST: Final = 4400
    UNAUTHENTICATED: Final = 4401
    FORBIDDEN: Final = 4403
    DEVICE_NOT_REGISTERED: Final = 4404
    HEARTBEAT_TIMEOUT: Final = 4408


MAX_BODY_BYTES: Final = 65_536
TIMESTAMP_TOLERANCE_MS: Final = 300_000
HEARTBEAT_INTERVAL_MS: Final = 25_000
HEARTBEAT_TIMEOUT_MS: Final = 60_000
DEFAULT_TTL_SECONDS: Final = 86_400
MAX_TTL_SECONDS: Final = 2_419_200
DEFAULT_COLLAPSE_WINDOW_MS: Final = 3_000
MAX_COLLAPSE_WINDOW_MS: Final = 60_000
MAX_BUFFERED_PER_DEVICE: Final = 500
PUSH_PAYLOAD_LIMIT_BYTES: Final = 3_800
IDEMPOTENCY_WINDOW_MS: Final = 24 * 60 * 60 * 1000
IDEMPOTENCY_MAX_ENTRIES: Final = 100_000
