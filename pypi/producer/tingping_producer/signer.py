"""HMAC-SHA256 request signing (PROTOCOL.md §3.1).

X-Signature = lowercase_hex(HMAC_SHA256(UTF8(secret), UTF8(X-Timestamp + "." + body)))
"""

from __future__ import annotations

import hashlib
import hmac


def compute_signature(secret: str, timestamp: str, body: str | bytes) -> str:
    raw = body.encode("utf-8") if isinstance(body, str) else body
    mac = hmac.new(secret.encode("utf-8"), f"{timestamp}.".encode(), hashlib.sha256)
    mac.update(raw)
    return mac.hexdigest()


def sign_request(api_key: str, api_secret: str, body: str | bytes, now_ms: int) -> dict[str, str]:
    """The three authentication headers for one attempt, with a fresh timestamp."""
    timestamp = str(int(now_ms))
    return {
        "X-API-Key": api_key,
        "X-Timestamp": timestamp,
        "X-Signature": compute_signature(api_secret, timestamp, body),
    }
