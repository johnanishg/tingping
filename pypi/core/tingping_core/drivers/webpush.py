"""W3C Web Push with VAPID (RFC 8030, 8291, 8292; PROTOCOL.md §7.3).

Needs the ``webpush`` extra: ``pip install "tingping-core[webpush]"``.
"""

from __future__ import annotations

import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

from ..frames import NotificationFrame, fit_payload
from ..jsonutil import dumps
from ..models import DeviceRegistration
from ..protocol import PUSH_PAYLOAD_LIMIT_BYTES
from ..validation import WebPushSubscription
from ._jwt import b64url, b64url_decode, es256_jwt
from .base import DriverResult, PushContext, PushDriver

if TYPE_CHECKING:
    import httpx


@dataclass(frozen=True)
class VapidConfig:
    """VAPID credentials. Keys are URL-safe base64, interchangeable with the npm server's."""

    #: ``mailto:`` or ``https:`` contact URI for the push service operator.
    subject: str
    public_key: str
    private_key: str


@dataclass(frozen=True)
class WebPushRequest:
    endpoint: str
    headers: dict[str, str]
    body: bytes


#: Sends one encrypted request and returns the HTTP status. Injectable for tests.
WebPushSender = Callable[[WebPushRequest], Awaitable[int]]


def generate_vapid_keys() -> dict[str, str]:
    """A new VAPID key pair: ``{"public_key": ..., "private_key": ...}`` (URL-safe base64)."""
    key = ec.generate_private_key(ec.SECP256R1())
    public = key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    private = key.private_numbers().private_value.to_bytes(32, "big")
    return {"public_key": b64url(public), "private_key": b64url(private)}


def _vapid_key(private_key: str) -> ec.EllipticCurvePrivateKey:
    raw = b64url_decode(private_key)
    if len(raw) != 32:
        raise ValueError("vapid private_key must be 32 bytes of URL-safe base64")
    return ec.derive_private_key(int.from_bytes(raw, "big"), ec.SECP256R1())


def vapid_authorization(
    endpoint: str, vapid: VapidConfig, now_s: int, key: ec.EllipticCurvePrivateKey | None = None
) -> str:
    """The ``Authorization: vapid t=…, k=…`` header for an endpoint (RFC 8292)."""
    parts = urlsplit(endpoint)
    claims = {"aud": f"{parts.scheme}://{parts.netloc}", "exp": now_s + 12 * 3600, "sub": vapid.subject}
    token = es256_jwt({"typ": "JWT", "alg": "ES256"}, claims, key or _vapid_key(vapid.private_key))
    return f"vapid t={token}, k={vapid.public_key}"


def encrypt_payload(subscription: WebPushSubscription, payload: str) -> bytes:
    """aes128gcm content encoding for one subscription (RFC 8291)."""
    import http_ece

    keys = subscription["keys"]
    sender_key = ec.generate_private_key(ec.SECP256R1())
    body: bytes = http_ece.encrypt(
        payload.encode("utf-8"),
        private_key=sender_key,
        dh=b64url_decode(keys["p256dh"]),
        auth_secret=b64url_decode(keys["auth"]),
        version="aes128gcm",
    )
    return body


class WebPushDriver(PushDriver):
    name = "webpush"

    def __init__(
        self,
        vapid: VapidConfig,
        *,
        sender: WebPushSender | None = None,
        timeout_ms: int = 10_000,
        clock: Callable[[], float] = time.time,
    ) -> None:
        if not vapid.subject or not vapid.public_key or not vapid.private_key:
            raise ValueError("vapid.subject, vapid.public_key and vapid.private_key are required")
        self.vapid = vapid
        self._key = _vapid_key(vapid.private_key)
        self._timeout = timeout_ms / 1000
        self._clock = clock
        self._sender = sender
        self._client: httpx.AsyncClient | None = None

    @property
    def public_key(self) -> str:
        return self.vapid.public_key

    def supports(self, device: DeviceRegistration) -> bool:
        return device.platform == "web" and device.subscription is not None

    def build_request(self, subscription: WebPushSubscription, payload: str, context: PushContext) -> WebPushRequest:
        return WebPushRequest(
            endpoint=subscription["endpoint"],
            headers={
                "TTL": str(context.ttl_seconds),
                "Urgency": "high" if context.priority == "high" else "normal",
                "Content-Encoding": "aes128gcm",
                "Content-Type": "application/octet-stream",
                "Authorization": vapid_authorization(
                    subscription["endpoint"], self.vapid, int(self._clock()), self._key
                ),
            },
            body=encrypt_payload(subscription, payload),
        )

    async def send(self, device: DeviceRegistration, frame: NotificationFrame, context: PushContext) -> DriverResult:
        if device.subscription is None:
            return DriverResult.failed("device has no Web Push subscription")
        fitted = fit_payload(frame, dumps, PUSH_PAYLOAD_LIMIT_BYTES)
        try:
            request = self.build_request(device.subscription, fitted.payload, context)
            status = await (self._sender or self._post)(request)
        except Exception as error:  # noqa: BLE001 - reported as a failed delivery
            return DriverResult.failed("push request failed", error)
        if status in (404, 410):
            return DriverResult.gone(f"push service responded {status}")
        if not 200 <= status < 300:
            return DriverResult.failed(f"push service responded {status}")
        return DriverResult.delivered() if fitted.level == 0 else DriverResult.wakeup()

    async def _post(self, request: WebPushRequest) -> int:
        import httpx

        if self._client is None:
            self._client = httpx.AsyncClient(timeout=self._timeout)
        response = await self._client.post(request.endpoint, headers=request.headers, content=request.body)
        return response.status_code

    async def close(self) -> None:
        client, self._client = self._client, None
        if client is not None:
            await client.aclose()


__all__ = [
    "VapidConfig",
    "WebPushDriver",
    "WebPushRequest",
    "WebPushSender",
    "encrypt_payload",
    "generate_vapid_keys",
    "vapid_authorization",
]
