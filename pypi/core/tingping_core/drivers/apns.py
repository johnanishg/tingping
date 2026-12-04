"""Direct APNs over HTTP/2 with token (``.p8``) auth (PROTOCOL.md §7.3).

Needs the ``apns`` extra: ``pip install "tingping-core[apns]"``.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal
from urllib.parse import quote

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

from ..encryption import seal_payload
from ..frames import NotificationFrame, fit_payload
from ..jsonutil import dumps, loads
from ..models import DeviceRegistration
from ..protocol import PUSH_PAYLOAD_LIMIT_BYTES
from ..ulid import now_ms
from ._jwt import es256_jwt
from .base import DriverResult, PushContext, PushDriver

if TYPE_CHECKING:
    import httpx

PRODUCTION_ORIGIN = "https://api.push.apple.com"
SANDBOX_ORIGIN = "https://api.sandbox.push.apple.com"
_JWT_REFRESH_MS = 50 * 60 * 1000
_GONE_REASONS = {"BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"}
_TOKEN_REASONS = {"ExpiredProviderToken", "InvalidProviderToken"}
_APNS_TOKEN = re.compile(r"^(?:[0-9a-fA-F]{2}){32,100}$")
#: Characters encodeURIComponent leaves alone, so both servers build the same path.
_URI_COMPONENT_SAFE = "-_.!~*'()"


@dataclass(frozen=True)
class ApnsConfig:
    #: 10-character Apple Developer Team ID.
    team_id: str
    #: 10-character Key ID of the ``.p8`` key.
    key_id: str
    #: Contents of the ``.p8`` file (PEM).
    private_key: str
    #: The app's bundle identifier, sent as ``apns-topic``.
    bundle_id: str
    environment: Literal["production", "sandbox"] = "production"
    #: Overrides the APNs origin (e.g. a local test server).
    endpoint: str | None = None
    #: ``alert``: visible (encrypted when the device has a key). ``silent``: always background wake-ups.
    mode: Literal["alert", "silent"] = "alert"
    #: Placeholder shown until the Notification Service Extension decrypts the payload.
    encrypted_alert: dict[str, str] | None = None
    request_timeout_ms: int = 10_000


@dataclass(frozen=True)
class ApnsRequest:
    path: str
    headers: dict[str, str]
    payload: dict[str, Any]
    body: str
    #: The driver result when APNs answers 200.
    on_success: Literal["delivered", "wakeup"]


def is_apns_device_token(token: str) -> bool:
    """64–200 hex characters, even length. Other ``ios`` tokens are WebSocket-only."""
    return _APNS_TOKEN.match(token) is not None


def apns_collapse_id(collapse_key: str) -> str:
    raw = collapse_key.encode("utf-8")
    return collapse_key if len(raw) <= 64 else hashlib.sha256(raw).hexdigest()


def build_apns_request(
    device: DeviceRegistration,
    frame: NotificationFrame,
    context: PushContext,
    *,
    bundle_id: str,
    mode: str = "alert",
    encrypted_alert: dict[str, str] | None = None,
) -> ApnsRequest:
    """Builds the APNs request for a frame. Pure apart from the nonce of encrypted payloads."""
    background = mode == "silent" or frame["notification"] is None
    headers = {
        "apns-topic": bundle_id,
        "apns-push-type": "background" if background else "alert",
        "apns-priority": "10" if not background and context.priority == "high" else "5",
        "apns-expiration": "0" if context.ttl_seconds == 0 else str(frame["timestamp"] // 1000 + context.ttl_seconds),
    }
    if context.collapse_key is not None:
        headers["apns-collapse-id"] = apns_collapse_id(context.collapse_key)
    path = "/3/device/" + quote(device.token, safe=_URI_COMPONENT_SAFE)

    if background:
        wake: dict[str, Any] = {"aps": {"content-available": 1}, "tp_wake": {"message_id": frame["message_id"]}}
        return ApnsRequest(path, headers, wake, dumps(wake), "wakeup")

    built: dict[str, Any] = {}
    key = device.encryption_key

    def build(f: dict[str, Any]) -> str:
        nonlocal built
        if key is not None:
            placeholder = encrypted_alert or {"title": "New notification"}
            built = {
                "aps": {
                    "alert": {"title": placeholder["title"], "body": placeholder.get("body", "")},
                    "mutable-content": 1,
                },
                "tp_enc": seal_payload(key, dumps(f)),
            }
        else:
            notification = f.get("notification") or {}
            aps: dict[str, Any] = {
                "alert": {"title": notification.get("title", ""), "body": notification.get("body", "")},
                "sound": "default",
            }
            if f.get("collapse_key") is not None:
                aps["thread-id"] = f["collapse_key"]
            built = {"aps": aps, "tp": f}
        return dumps(built)

    fitted = fit_payload(frame, build, PUSH_PAYLOAD_LIMIT_BYTES)
    return ApnsRequest(path, headers, built, fitted.payload, "delivered" if fitted.level == 0 else "wakeup")


def create_apns_jwt(team_id: str, key_id: str, private_key: str | ec.EllipticCurvePrivateKey, issued_at_s: int) -> str:
    key = _load_key(private_key) if isinstance(private_key, str) else private_key
    return es256_jwt({"alg": "ES256", "kid": key_id}, {"iss": team_id, "iat": issued_at_s}, key)


def _load_key(pem: str) -> ec.EllipticCurvePrivateKey:
    key = serialization.load_pem_private_key(pem.encode(), password=None)
    if not isinstance(key, ec.EllipticCurvePrivateKey):
        raise ValueError("the APNs key must be an EC (P-256) private key")
    return key


class ApnsDriver(PushDriver):
    name = "apns"

    def __init__(
        self,
        config: ApnsConfig,
        *,
        now: Callable[[], int] = now_ms,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        for field in ("team_id", "key_id", "private_key", "bundle_id"):
            if not getattr(config, field):
                raise ValueError(f"apns.{field} is required")
        self.config = config
        self._key = _load_key(config.private_key)
        self._now = now
        self._origin = config.endpoint or (SANDBOX_ORIGIN if config.environment == "sandbox" else PRODUCTION_ORIGIN)
        self._client = client
        self._owns_client = client is None
        self._jwt: tuple[str, int] | None = None

    def supports(self, device: DeviceRegistration) -> bool:
        return device.platform == "ios" and is_apns_device_token(device.token)

    async def send(self, device: DeviceRegistration, frame: NotificationFrame, context: PushContext) -> DriverResult:
        request = build_apns_request(
            device,
            frame,
            context,
            bundle_id=self.config.bundle_id,
            mode=self.config.mode,
            encrypted_alert=self.config.encrypted_alert,
        )
        try:
            status, body = await self._post(request)
        except Exception as error:  # noqa: BLE001 - reported as a failed delivery
            return DriverResult.failed("APNs request failed", error)
        if status == 200:
            return DriverResult(request.on_success)
        reason = _reason_of(body)
        if status == 410 or reason in _GONE_REASONS:
            return DriverResult.gone(reason or f"APNs responded {status}")
        if reason in _TOKEN_REASONS:
            self._jwt = None
        return DriverResult.failed(f"APNs responded {status}" + (f" ({reason})" if reason else ""))

    def provider_token(self) -> str:
        now = self._now()
        if self._jwt is None or now - self._jwt[1] > _JWT_REFRESH_MS:
            self._jwt = (create_apns_jwt(self.config.team_id, self.config.key_id, self._key, now // 1000), now)
        return self._jwt[0]

    async def _post(self, request: ApnsRequest) -> tuple[int, str]:
        import httpx

        if self._client is None:
            self._client = httpx.AsyncClient(http2=True, timeout=self.config.request_timeout_ms / 1000)
        response = await self._client.post(
            self._origin + request.path,
            headers={
                "authorization": f"bearer {self.provider_token()}",
                "content-type": "application/json",
                **request.headers,
            },
            content=request.body.encode("utf-8"),
        )
        return response.status_code, response.text

    async def close(self) -> None:
        client, self._client = self._client, None
        if client is not None and self._owns_client:
            await client.aclose()


def _reason_of(body: str) -> str:
    try:
        parsed = loads(body)
    except ValueError:
        return ""
    reason = parsed.get("reason") if isinstance(parsed, dict) else None
    return reason if isinstance(reason, str) else ""
