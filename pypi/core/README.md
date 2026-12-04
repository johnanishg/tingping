# tingping-core

The tingping push server for Python. It is a FastAPI router you mount in your own app. It keeps device registrations in **your** database through a five-method adapter, accepts HMAC-signed events from producers, collapses bursts, and delivers over:

- **WebSocket** with store-and-forward: frames wait for offline devices and are re-sent until acknowledged;
- **Web Push** with VAPID, so browsers get notifications while the tab is closed;
- **APNs** directly, over HTTP/2 with a `.p8` token key;
- Android and React Native clients over the same WebSocket, with no Firebase project.

It speaks the same [wire protocol](https://github.com/johnanishg/tingping/blob/main/PROTOCOL.md) as the npm `@tingping/core` server, so any tingping client or producer works with either server.

```bash
pip install "tingping-core[all]"      # Web Push + APNs
pip install tingping-core             # WebSocket only
pip install "tingping-core[webpush]"  # + Web Push
pip install "tingping-core[apns]"     # + APNs
```

Requires Python 3.10+.

## Quick start

```python
from contextlib import asynccontextmanager

from fastapi import FastAPI
from tingping_core import AuthRequest, ClientIdentity, InMemoryStorageAdapter, TingPingEngine, create_router
from tingping_core.drivers.webpush import VapidConfig

engine = TingPingEngine(
    InMemoryStorageAdapter(),                       # swap for your database adapter (below)
    producer_secrets={"tp_live_key": "a-long-random-secret"},
    vapid=VapidConfig("mailto:ops@example.com", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY),
)


async def authenticate(request: AuthRequest) -> ClientIdentity | None:
    # Browsers send the token in the Authorization header; WebSocket handshakes may use ?access_token=
    token = request.headers.get("authorization", "").removeprefix("Bearer ") or request.query.get("access_token")
    user = await verify_session_token(token)       # your existing auth
    return ClientIdentity(user.id, tenant_id=user.org_id) if user else None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    yield
    await engine.close()      # closes sockets with 1001 so clients reconnect elsewhere


app = FastAPI(lifespan=lifespan)
app.include_router(create_router(engine, authenticate=authenticate))   # serves /tingping/*
```

`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `verify_session_token` stand for your own configuration and auth. Generate a VAPID key pair once and store it:

```bash
python -c "from tingping_core.drivers.webpush import generate_vapid_keys; print(generate_vapid_keys())"
```

To run tingping as a standalone service, use `create_app(engine, authenticate=..., cors_origins=[...])` instead. It returns a FastAPI app that closes the engine on shutdown.

### Endpoints

All endpoints sit under the prefix (default `/tingping`):

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | none | liveness |
| `GET` | `/vapid-public-key` | none | the browser's `applicationServerKey` |
| `POST` | `/devices/register` | `authenticate` | upsert a device |
| `POST` | `/devices/unregister` | `authenticate` | remove a device |
| `POST` | `/dispatch` | HMAC (`X-API-Key`, `X-Timestamp`, `X-Signature`) | producers send events |
| `WS` | `/ws?user_id=…&device_id=…` | `authenticate` | live delivery |

Without an `authenticate` hook, the server trusts the `user_id` the client sends and logs one `UNAUTHENTICATED` warning. That is fine on a laptop but never acceptable in production.

## Your database: the storage adapter

Implement five async methods over your own table. tingping never runs migrations or opens connections of its own.

```python
from tingping_core import DeviceRegistration, PushStorageAdapter


class PostgresAdapter(PushStorageAdapter):
    def __init__(self, pool):            # e.g. an asyncpg pool
        self.pool = pool

    async def save_device(self, record: DeviceRegistration) -> None: ...        # upsert by record.token
    async def remove_device(self, token: str) -> None: ...                       # unknown tokens are not an error
    async def get_devices_by_user_id(self, user_id: str) -> list[DeviceRegistration]: ...
    async def get_devices_by_tenant_id(self, tenant_id: str) -> list[DeviceRegistration]: ...
    async def get_devices_by_topic(self, topic: str) -> list[DeviceRegistration]: ...
```

A complete SQLite adapter is in [`examples/python-server`](https://github.com/johnanishg/tingping/tree/main/examples/python-server). Run the conformance suite against your adapter to check it behaves like the reference one:

```python
import pytest
from tingping_core.testing import adapter_conformance_cases


@pytest.mark.parametrize("case", adapter_conformance_cases(make_empty_adapter), ids=lambda c: c.name)
async def test_my_adapter(case):
    await case.run()
```

## Sending from the server itself

Producers on other machines should use [`tingping-producer`](https://pypi.org/project/tingping-producer/), which signs requests and survives outages. Code running inside the server process can skip HTTP:

```python
await engine.send(user_id="usr_101", title="Payment received", body="₹4,200 from Acme", data={"route": "/payments/88"})
await engine.send(tenant_id="comp_99", title="New invoice", collapse_key="comp_99_sync", collapse_window_ms=3000)
await engine.send(topic="maintenance", data={"type": "SCHEDULE_CHANGED"})   # data-only: no visible notification
```

## APNs

```python
from tingping_core.drivers.apns import ApnsConfig

engine = TingPingEngine(
    storage,
    apns=ApnsConfig(
        team_id="ABCDE12345",
        key_id="KEY1234567",
        private_key=open("AuthKey_KEY1234567.p8").read(),
        bundle_id="com.example.app",
        environment="production",       # "sandbox" for development builds
    ),
)
```

iOS devices that register a hex APNs device token get pushes through Apple when they are not connected. Other iOS registrations are WebSocket-only. iOS devices that register an `encryption_key` receive the APNs payload end-to-end encrypted (AES-256-GCM, field `tp_enc`), so Apple sees only ciphertext. Web Push payloads are always encrypted to the browser's own keys (RFC 8291).

## Events

```python
engine.on("delivered", lambda e: print("delivered", e["message_id"], "to", e["token"], "via", e["channel"]))
engine.on("pruned", lambda e: print("removed dead device", e["token"], e["reason"]))
```

The events are `accepted`, `delivered`, `buffered`, `acked`, `pruned`, `connected`, `disconnected` and `error`. `on()` returns a function that unsubscribes. Listeners are called synchronously and must not block; start async work from them with `asyncio.create_task`.

## Multiple workers

The engine keeps WebSocket sessions, the collapse window and the offline buffer in process memory, so run tingping in a single worker process (`uvicorn app:app --workers 1`). The `offline_store=` parameter takes your own `OfflineStore` implementation if buffered frames must survive restarts.

## License

Apache License 2.0. Copyright 2026 InnvoSols Technologies. The `LICENSE` and `NOTICE` files ship with the package.
