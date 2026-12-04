"""The shared contract fixtures (tests/contract/*.json), also run by the npm packages."""

from __future__ import annotations

import hashlib
import json
from typing import Any

import httpx
import pytest
from contract_fixtures import ids, load_contract, scenario_dispatch, scenario_events

from tingping_core import (
    BurstCollapser,
    CollapsedMessage,
    DeviceRegistration,
    InMemoryStorageAdapter,
    ManualScheduler,
    PushContext,
    TingPingEngine,
    TingPingError,
    build_dispatch_body,
    build_notification_frame,
    compute_signature,
    create_app,
    dumps,
    encode_ulid,
    fit_payload,
    open_payload,
    parse_client_frame,
    seal_payload,
    validate_dispatch,
    validate_register,
    validate_unregister,
)
from tingping_core.drivers.apns import build_apns_request, is_apns_device_token
from tingping_core.validation import ClientFrameError

HMAC = load_contract("hmac_vectors.json")
ULIDS = load_contract("ulid_vectors.json")
ENCRYPTION = load_contract("encryption_vectors.json")
DISPATCH = load_contract("dispatch_validation.json")["cases"]
REGISTER = load_contract("register_validation.json")
FRAMES = load_contract("frames.json")
PRODUCER = load_contract("producer_cases.json")["cases"]
TRUNCATION = load_contract("push_truncation.json")
APNS = load_contract("apns_requests.json")
HTTP = load_contract("http_dispatch_cases.json")
COLLAPSE = load_contract("collapse_scenarios.json")["scenarios"]


@pytest.mark.parametrize("v", HMAC, ids=ids(HMAC))
def test_hmac_vectors(v: dict[str, str]) -> None:
    assert compute_signature(v["secret"], v["timestamp"], v["body"]) == v["signature"]
    assert compute_signature(v["secret"], v["timestamp"], v["body"].encode()) == v["signature"]


@pytest.mark.parametrize("v", ULIDS, ids=ids(ULIDS, "ulid"))
def test_ulid_vectors(v: dict[str, Any]) -> None:
    assert encode_ulid(v["time_ms"], bytes.fromhex(v["random_hex"])) == v["ulid"]


@pytest.mark.parametrize("v", ENCRYPTION, ids=ids(ENCRYPTION))
def test_encryption_vectors(v: dict[str, str]) -> None:
    assert seal_payload(v["key"], v["plaintext"], bytes.fromhex(v["nonce_hex"])) == v["sealed"]
    assert open_payload(v["key"], v["sealed"]) == v["plaintext"]


@pytest.mark.parametrize("c", DISPATCH, ids=ids(DISPATCH))
def test_dispatch_validation(c: dict[str, Any]) -> None:
    if c["valid"]:
        assert validate_dispatch(c["input"]) == c["normalized"]
    else:
        with pytest.raises(TingPingError) as info:
            validate_dispatch(c["input"])
        assert (info.value.status, info.value.code) == (400, "VALIDATION_ERROR")


@pytest.mark.parametrize("c", REGISTER["register"], ids=ids(REGISTER["register"]))
def test_register_validation(c: dict[str, Any]) -> None:
    if c["valid"]:
        assert validate_register(c["input"]) == c["normalized"]
    else:
        with pytest.raises(TingPingError) as info:
            validate_register(c["input"])
        assert info.value.code == "VALIDATION_ERROR"


@pytest.mark.parametrize("c", REGISTER["unregister"], ids=ids(REGISTER["unregister"]))
def test_unregister_validation(c: dict[str, Any]) -> None:
    if c["valid"]:
        assert validate_unregister(c["input"]) == c["normalized"]
    else:
        with pytest.raises(TingPingError):
            validate_unregister(c["input"])


@pytest.mark.parametrize("c", FRAMES["notification_frames"], ids=ids(FRAMES["notification_frames"]))
def test_build_notification_frame(c: dict[str, Any]) -> None:
    frame = build_notification_frame(
        validate_dispatch(c["dispatch"]), c["message_id"], c["timestamp"], c["collapsed_count"]
    )
    assert frame == c["frame"]
    assert list(frame) == list(c["frame"])  # key order is part of the frame shape


@pytest.mark.parametrize("c", FRAMES["client_frames"], ids=ids(FRAMES["client_frames"]))
def test_parse_client_frame(c: dict[str, Any]) -> None:
    if c["valid"]:
        assert parse_client_frame(c["raw"]) == c["frame"]
    else:
        with pytest.raises(ClientFrameError):
            parse_client_frame(c["raw"])


@pytest.mark.parametrize("c", PRODUCER, ids=ids(PRODUCER))
def test_producer_cases(c: dict[str, Any]) -> None:
    if c.get("error"):
        with pytest.raises(ValueError):
            build_dispatch_body(lambda: "evt_generated", **c["input"])
    else:
        body = build_dispatch_body(lambda: "evt_generated", **c["input"])
        assert body == c["body"]
        validate_dispatch(body)  # every producer body is server-valid


def _apns_alert(f: dict[str, Any]) -> str:
    notification = f.get("notification") or {}
    aps: dict[str, Any] = {
        "alert": {"title": notification.get("title", ""), "body": notification.get("body", "")},
        "sound": "default",
    }
    if f.get("collapse_key") is not None:
        aps["thread-id"] = f["collapse_key"]
    return dumps({"aps": aps, "tp": f})


@pytest.mark.parametrize("c", TRUNCATION["cases"], ids=ids(TRUNCATION["cases"]))
def test_push_payload_fitting(c: dict[str, Any]) -> None:
    frame = TRUNCATION["frames"][c["frame"]]
    encode = dumps if c["encoding"] == "webpush" else _apns_alert
    fitted = fit_payload(frame, encode, c["limit_bytes"])
    assert fitted.level == c["level"]
    assert len(fitted.payload.encode()) <= c["limit_bytes"]
    expected = frame if c["level"] == 0 else TRUNCATION["expected_frames"][c["frame"]][str(c["level"])]
    assert fitted.frame == expected


@pytest.mark.parametrize("c", APNS["cases"], ids=ids(APNS["cases"]))
def test_apns_requests(c: dict[str, Any]) -> None:
    frame = APNS[c["frame"]]
    device = DeviceRegistration(
        user_id="u", tenant_id=None, platform="ios", token=c["device"]["token"],
        encryption_key=c["device"]["encryption_key"],
    )  # fmt: skip
    context = PushContext(c["context"]["ttl_seconds"], c["context"]["priority"], c["context"]["collapse_key"])
    request = build_apns_request(
        device,
        frame,
        context,
        bundle_id=c["config"]["bundle_id"],
        mode=c["config"]["mode"],
        encrypted_alert=c["config"]["encrypted_alert"],
    )
    headers = dict(c["headers"])
    if headers.get("apns-collapse-id") == "$sha256_of_collapse_key":
        headers["apns-collapse-id"] = hashlib.sha256(c["context"]["collapse_key"].encode()).hexdigest()
    assert request.path == c["path"]
    assert request.headers == headers
    assert request.on_success == c["on_success"]
    assert json.loads(request.body) == request.payload
    if "payload" in c:
        assert request.payload == c["payload"]
    if "payload_keys" in c:
        assert sorted(request.payload) == sorted(c["payload_keys"])
        assert request.payload["aps"] == c["payload_aps"]
        assert json.loads(open_payload(c["device"]["encryption_key"], request.payload["tp_enc"])) == frame


@pytest.mark.parametrize("c", APNS["token_support"], ids=ids(APNS["token_support"]))
def test_apns_token_support(c: dict[str, Any]) -> None:
    assert is_apns_device_token(c["token"]) is c["supported"]


@pytest.mark.parametrize("c", HTTP["cases"], ids=ids(HTTP["cases"]))
async def test_http_dispatch_ordering(c: dict[str, Any]) -> None:
    now = HTTP["server_now_ms"]
    engine = TingPingEngine(InMemoryStorageAdapter(), producer_secrets=HTTP["secrets"], now=lambda: now)
    app = create_app(engine)
    body: str = HTTP["valid_body"] if c["body"] == "$valid_body" else c["body"]
    timestamp = str(now + c["timestamp_offset_ms"]) if "timestamp_offset_ms" in c else c.get("timestamp")
    headers = {"content-type": "application/json"}
    if c["api_key"] is not None:
        headers["x-api-key"] = c["api_key"]
    if timestamp is not None:
        headers["x-timestamp"] = timestamp
    secret = HTTP["secrets"]["tp_test_key"]
    signature = c["signature"]
    if signature == "valid":
        headers["x-signature"] = compute_signature(secret, timestamp or "", body)
    elif signature == "uppercase":
        headers["x-signature"] = compute_signature(secret, timestamp or "", body).upper()
    elif signature == "wrong_secret":
        headers["x-signature"] = compute_signature("not-the-secret", timestamp or "", body)
    elif signature is not None:
        headers["x-signature"] = signature["literal"]
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post("/tingping/dispatch", headers=headers, content=body.encode("utf-8"))
    payload = response.json()
    assert response.status_code == c["status"], payload
    if "code" in c:
        assert payload["error"]["code"] == c["code"]
    if "response" in c:
        assert payload == c["response"]
    await engine.close()


@pytest.mark.parametrize("scenario", COLLAPSE, ids=ids(COLLAPSE))
async def test_collapse_scenarios(scenario: dict[str, Any]) -> None:
    clock = ManualScheduler()
    delivered: list[dict[str, Any]] = []

    def on_flush(message: CollapsedMessage) -> None:
        d = message.dispatch
        delivered.append(
            {
                "at_ms": clock.now(),
                "event_id": d["id"],
                "title": d["notification"]["title"] if d["notification"] else None,
                "collapsed_count": message.collapsed_count,
                "priority": d["options"]["priority"],
                "collapse_key": d["options"]["collapse_key"],
                "target": d["target"],
            }
        )

    collapser = BurstCollapser(on_flush, scheduler=clock)
    elapsed = 0
    for event in scenario_events(scenario["events"]):
        await clock.advance(event["at_ms"] - elapsed)
        elapsed = event["at_ms"]
        collapser.submit(validate_dispatch(scenario_dispatch(event)))
    await clock.advance(70_000)
    assert delivered == scenario["deliveries"]
    assert collapser.pending_buckets == 0
