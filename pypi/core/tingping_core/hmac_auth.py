"""HMAC-SHA256 producer authentication (PROTOCOL.md §3.1).

signature = lowercase_hex(HMAC_SHA256(UTF8(secret), UTF8(timestamp + "." + body)))
"""

from __future__ import annotations

import hashlib
import hmac
import inspect
import re
from collections.abc import Awaitable, Callable, Mapping
from typing import Union

from .errors import TingPingError
from .protocol import TIMESTAMP_TOLERANCE_MS

SecretResolver = Callable[[str], Union[str, Awaitable[Union[str, None]], None]]

_TIMESTAMP = re.compile(r"^[0-9]{1,16}$")
_SIGNATURE = re.compile(r"^[0-9a-f]{64}$")


def compute_signature(secret: str, timestamp: str, body: str | bytes) -> str:
    raw = body.encode("utf-8") if isinstance(body, str) else body
    mac = hmac.new(secret.encode("utf-8"), f"{timestamp}.".encode(), hashlib.sha256)
    mac.update(raw)
    return mac.hexdigest()


def get_header(headers: Mapping[str, str], name: str) -> str | None:
    """Case-insensitive header lookup; empty values count as missing."""
    wanted = name.lower()
    for key, value in headers.items():
        if key.lower() == wanted:
            return value or None
    return None


async def verify_signed_request(
    headers: Mapping[str, str],
    raw_body: bytes,
    resolve_secret: SecretResolver,
    now: int,
    tolerance_ms: int = TIMESTAMP_TOLERANCE_MS,
) -> str:
    """Applies the checks of PROTOCOL.md §3.1 (steps 2–6) in order. Returns the API key."""
    api_key = get_header(headers, "x-api-key")
    timestamp = get_header(headers, "x-timestamp")
    signature = get_header(headers, "x-signature")
    if api_key is None or timestamp is None or signature is None:
        raise TingPingError(401, "MISSING_AUTH_HEADERS", "X-API-Key, X-Timestamp and X-Signature headers are required")
    if _TIMESTAMP.match(timestamp) is None:
        raise TingPingError(401, "INVALID_TIMESTAMP", "X-Timestamp must be integer epoch milliseconds")
    if abs(now - int(timestamp)) > tolerance_ms:
        raise TingPingError(
            401, "TIMESTAMP_OUT_OF_WINDOW", f"X-Timestamp is more than {tolerance_ms} ms away from server time"
        )
    secret = resolve_secret(api_key)
    if inspect.isawaitable(secret):
        secret = await secret
    if not secret:
        raise TingPingError(401, "UNKNOWN_API_KEY", "unknown X-API-Key")
    received = signature.lower()
    expected = compute_signature(secret, timestamp, raw_body)
    if _SIGNATURE.match(received) is None or not hmac.compare_digest(expected, received):
        raise TingPingError(401, "INVALID_SIGNATURE", "X-Signature does not match the request body")
    return api_key
