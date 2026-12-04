from __future__ import annotations

import base64
import json
from typing import Any

import http_ece
import httpx
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from helpers import device

from tingping_core import NotificationFrame, PushContext
from tingping_core.drivers.apns import ApnsConfig, ApnsDriver, create_apns_jwt
from tingping_core.drivers.webpush import (
    VapidConfig,
    WebPushDriver,
    WebPushRequest,
    generate_vapid_keys,
    vapid_authorization,
)


def b64url_decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def verify_es256(token: str, public_key: ec.EllipticCurvePublicKey) -> tuple[dict[str, Any], dict[str, Any]]:
    header, claims, signature = token.split(".")
    raw = b64url_decode(signature)
    assert len(raw) == 64
    der = encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big"))
    public_key.verify(der, f"{header}.{claims}".encode(), ec.ECDSA(hashes.SHA256()))
    return json.loads(b64url_decode(header)), json.loads(b64url_decode(claims))


def frame(**overrides: Any) -> NotificationFrame:
    base: dict[str, Any] = {
        "type": "NOTIFICATION",
        "message_id": "msg_1",
        "event_id": "evt_1",
        "collapse_key": None,
        "collapsed_count": 1,
        "notification": {"title": "Hello", "body": "World", "icon": None, "click_action": None},
        "data": {"k": "v"},
        "timestamp": 1_735_689_600_000,
    }
    base.update(overrides)
    return base  # type: ignore[return-value]


# ----------------------------------------------------------------- Web Push


class Browser:
    """A subscription whose private keys we hold, to decrypt what the driver sends."""

    def __init__(self) -> None:
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.auth = b"0123456789abcdef"
        public = self.key.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        self.subscription = {
            "endpoint": "https://push.example.net/send/abc",
            "keys": {"p256dh": b64url(public), "auth": b64url(self.auth)},
        }

    def decrypt(self, body: bytes) -> dict[str, Any]:
        plain = http_ece.decrypt(body, private_key=self.key, auth_secret=self.auth, version="aes128gcm")
        return json.loads(plain)  # type: ignore[no-any-return]


def vapid() -> VapidConfig:
    keys = generate_vapid_keys()
    return VapidConfig("mailto:ops@example.com", keys["public_key"], keys["private_key"])


def test_generated_vapid_keys_have_web_push_shapes() -> None:
    keys = generate_vapid_keys()
    public = b64url_decode(keys["public_key"])
    assert len(public) == 65 and public[0] == 4
    assert len(b64url_decode(keys["private_key"])) == 32


def test_vapid_authorization_is_a_valid_es256_jwt() -> None:
    config = vapid()
    header = vapid_authorization("https://push.example.net:8443/send/x", config, 1_000)
    assert header.startswith("vapid t=") and header.endswith(f", k={config.public_key}")
    token = header[len("vapid t=") : header.index(",")]
    public = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b64url_decode(config.public_key))
    head, claims = verify_es256(token, public)
    assert head == {"typ": "JWT", "alg": "ES256"}
    assert claims == {"aud": "https://push.example.net:8443", "exp": 1_000 + 12 * 3600, "sub": "mailto:ops@example.com"}


async def test_webpush_encrypts_the_frame_with_ttl_and_urgency() -> None:
    browser = Browser()
    sent: list[WebPushRequest] = []

    async def sender(request: WebPushRequest) -> int:
        sent.append(request)
        return 201

    driver = WebPushDriver(vapid(), sender=sender)
    web = device(platform="web", subscription=browser.subscription)
    assert driver.supports(web) and not driver.supports(device(platform="web"))
    result = await driver.send(web, frame(), PushContext(3600, "high", None))
    assert result.status == "delivered"
    [request] = sent
    assert request.endpoint == browser.subscription["endpoint"]
    assert request.headers["TTL"] == "3600"
    assert request.headers["Urgency"] == "high"
    assert request.headers["Content-Encoding"] == "aes128gcm"
    assert browser.decrypt(request.body) == frame()


async def test_webpush_truncates_large_frames_and_reports_wakeup() -> None:
    browser = Browser()
    bodies: list[bytes] = []

    async def sender(request: WebPushRequest) -> int:
        bodies.append(request.body)
        return 201

    driver = WebPushDriver(vapid(), sender=sender)
    big = frame(data={"blob": "x" * 5000})
    result = await driver.send(
        device(platform="web", subscription=browser.subscription), big, PushContext(60, "normal", None)
    )
    assert result.status == "wakeup"
    received = browser.decrypt(bodies[0])
    assert received["truncated"] is True and received["data"] == {}


@pytest.mark.parametrize(("status", "expected"), [(404, "gone"), (410, "gone"), (429, "failed"), (500, "failed")])
async def test_webpush_status_mapping(status: int, expected: str) -> None:
    async def sender(_request: WebPushRequest) -> int:
        return status

    driver = WebPushDriver(vapid(), sender=sender)
    result = await driver.send(
        device(platform="web", subscription=Browser().subscription), frame(), PushContext(1, "normal", None)
    )
    assert result.status == expected
    assert str(status) in (result.reason or "")


async def test_webpush_network_errors_fail() -> None:
    async def sender(_request: WebPushRequest) -> int:
        raise httpx.ConnectError("refused")

    driver = WebPushDriver(vapid(), sender=sender)
    result = await driver.send(
        device(platform="web", subscription=Browser().subscription), frame(), PushContext(1, "normal", None)
    )
    assert result.status == "failed" and isinstance(result.error, httpx.ConnectError)


async def test_webpush_default_sender_posts_with_httpx(monkeypatch: pytest.MonkeyPatch) -> None:
    browser = Browser()
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(201)

    original = httpx.AsyncClient

    def patched(**kwargs: Any) -> httpx.AsyncClient:
        return original(transport=httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", patched)
    driver = WebPushDriver(vapid())
    result = await driver.send(
        device(platform="web", subscription=browser.subscription), frame(), PushContext(5, "normal", None)
    )
    assert result.status == "delivered"
    assert str(seen[0].url) == browser.subscription["endpoint"]
    assert seen[0].headers["urgency"] == "normal"
    assert browser.decrypt(seen[0].content) == frame()
    await driver.close()


def test_webpush_requires_complete_vapid_config() -> None:
    with pytest.raises(ValueError):
        WebPushDriver(VapidConfig("", "a", "b"))


# --------------------------------------------------------------------- APNs

TOKEN = "740f4707bebcf74f9b7c25d48e3358945f6aa01da5ddb387462c7eaf61bb78ad"


def p8() -> tuple[str, ec.EllipticCurvePublicKey]:
    key = ec.generate_private_key(ec.SECP256R1())
    pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    return pem.decode(), key.public_key()


class FakeApns:
    def __init__(self, responses: list[tuple[int, dict[str, Any] | None]]) -> None:
        self.responses = responses
        self.requests: list[httpx.Request] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        status, body = self.responses.pop(0) if self.responses else (200, None)
        return httpx.Response(status, json=body) if body is not None else httpx.Response(status)

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self.handler))


def apns_driver(
    fake: FakeApns, clock: list[int] | None = None, **config: Any
) -> tuple[ApnsDriver, ec.EllipticCurvePublicKey]:
    pem, public = p8()
    now = clock or [1_735_689_600_000]
    options: dict[str, Any] = {
        "team_id": "TEAM123456",
        "key_id": "KEY1234567",
        "private_key": pem,
        "bundle_id": "com.example.app",
    }
    options.update(config)
    return ApnsDriver(ApnsConfig(**options), now=lambda: now[0], client=fake.client()), public


async def test_apns_posts_alert_with_provider_token() -> None:
    fake = FakeApns([(200, None)])
    driver, public = apns_driver(fake, endpoint="https://apns.test")
    ios = device(platform="ios", token=TOKEN)
    assert driver.supports(ios)
    assert not driver.supports(device(platform="ios", token="ios_generated"))
    assert not driver.supports(device(platform="android", token=TOKEN))
    result = await driver.send(ios, frame(collapse_key="chat"), PushContext(60, "high", "chat"))
    assert result.status == "delivered"
    [request] = fake.requests
    assert str(request.url) == f"https://apns.test/3/device/{TOKEN}"
    assert request.headers["apns-topic"] == "com.example.app"
    assert request.headers["apns-push-type"] == "alert"
    assert request.headers["apns-priority"] == "10"
    assert request.headers["apns-collapse-id"] == "chat"
    payload = json.loads(request.content)
    assert payload["aps"] == {"alert": {"title": "Hello", "body": "World"}, "sound": "default", "thread-id": "chat"}
    assert payload["tp"]["message_id"] == "msg_1"
    scheme, token = request.headers["authorization"].split(" ")
    assert scheme == "bearer"
    head, claims = verify_es256(token, public)
    assert head == {"alg": "ES256", "kid": "KEY1234567"}
    assert claims == {"iss": "TEAM123456", "iat": 1_735_689_600}


async def test_apns_reuses_the_token_for_50_minutes_and_resets_on_expiry() -> None:
    clock = [1_000_000]
    fake = FakeApns([(200, None), (200, None), (403, {"reason": "ExpiredProviderToken"}), (200, None), (200, None)])
    driver, _ = apns_driver(fake, clock)
    ios = device(platform="ios", token=TOKEN)
    context = PushContext(60, "normal", None)
    await driver.send(ios, frame(), context)
    clock[0] += 49 * 60_000
    await driver.send(ios, frame(), context)
    tokens = [r.headers["authorization"] for r in fake.requests]
    assert tokens[0] == tokens[1]
    failed = await driver.send(ios, frame(), context)
    assert failed.status == "failed" and "ExpiredProviderToken" in (failed.reason or "")
    clock[0] += 1_000
    await driver.send(ios, frame(), context)
    assert fake.requests[3].headers["authorization"] != tokens[0]
    clock[0] += 51 * 60_000
    await driver.send(ios, frame(), context)
    assert fake.requests[4].headers["authorization"] != fake.requests[3].headers["authorization"]


@pytest.mark.parametrize(
    ("status", "body", "expected"),
    [
        (410, {"reason": "Unregistered"}, "gone"),
        (400, {"reason": "BadDeviceToken"}, "gone"),
        (400, {"reason": "DeviceTokenNotForTopic"}, "gone"),
        (429, {"reason": "TooManyRequests"}, "failed"),
        (500, None, "failed"),
    ],
)
async def test_apns_status_mapping(status: int, body: dict[str, Any] | None, expected: str) -> None:
    fake = FakeApns([(status, body)])
    driver, _ = apns_driver(fake)
    result = await driver.send(device(platform="ios", token=TOKEN), frame(), PushContext(60, "normal", None))
    assert result.status == expected


async def test_apns_background_wakeups_and_silent_mode() -> None:
    fake = FakeApns([])
    driver, _ = apns_driver(fake, mode="silent")
    result = await driver.send(device(platform="ios", token=TOKEN), frame(), PushContext(0, "high", None))
    assert result.status == "wakeup"
    request = fake.requests[0]
    assert request.headers["apns-push-type"] == "background"
    assert request.headers["apns-priority"] == "5"
    assert request.headers["apns-expiration"] == "0"
    assert json.loads(request.content) == {"aps": {"content-available": 1}, "tp_wake": {"message_id": "msg_1"}}


async def test_apns_network_errors_fail() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("slow")

    pem, _ = p8()
    driver = ApnsDriver(
        ApnsConfig("TEAM123456", "KEY1234567", pem, "com.example.app"),
        client=httpx.AsyncClient(transport=httpx.MockTransport(handler)),
    )
    result = await driver.send(device(platform="ios", token=TOKEN), frame(), PushContext(60, "normal", None))
    assert result.status == "failed"


def test_apns_config_validation() -> None:
    pem, _ = p8()
    with pytest.raises(ValueError):
        ApnsDriver(ApnsConfig("", "KEY", pem, "com.example.app"))
    non_ec_pem = (
        "-----BEGIN PRIVATE KEY-----\n"
        "MC4CAQAwBQYDK2VwBCIEIDp6kv8kQx1c5Jx8u1Jm0bq0v1lQfQq2bXl0bQpZJr9k\n"
        "-----END PRIVATE KEY-----\n"
    )
    with pytest.raises(ValueError):
        ApnsDriver(ApnsConfig("TEAM", "KEY", non_ec_pem, "com.example.app"))


def test_create_apns_jwt_matches_the_documented_shape() -> None:
    pem, public = p8()
    head, claims = verify_es256(create_apns_jwt("T", "K", pem, 42), public)
    assert head == {"alg": "ES256", "kid": "K"} and claims == {"iss": "T", "iat": 42}
