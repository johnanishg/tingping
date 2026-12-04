# tingping

[![CI](https://github.com/johnanishg/tingping/actions/workflows/ci.yml/badge.svg)](https://github.com/johnanishg/tingping/actions/workflows/ci.yml)

**Self-hosted push notifications for your own stack.** It is an open-source alternative to Firebase Cloud Messaging that runs inside the server you already have and stores devices in the database you already use.

- **Your database.** Devices live in your tables, behind a five-method adapter. Use Postgres, MySQL, SQLite, Mongo or anything else.
- **Your auth.** One `authenticate` hook maps a request to a user, so your existing sessions and JWTs work as they are.
- **Real-time first.**
  - WebSockets deliver while the app is open.
  - Offline devices get store-and-forward: frames wait and are re-sent until the device acknowledges them.
  - Burst collapse merges "50 invoices synced" into one notification.
- **Real push when closed.**
  - Web Push (VAPID) reaches browsers.
  - Direct APNs reaches iOS, optionally end-to-end encrypted.
  - No Google account and no third-party relay.
- **Producers that never lose events.** Scripts, workers and desktop agents write to a local SQLite outbox first, then deliver in order with HMAC signing and backoff.
- **Node.js and Python, interchangeable.** Both servers and both producers implement one wire protocol, checked by shared contract fixtures and cross-language tests.

```
 producers                          your server                              devices
┌──────────────────┐  HMAC-signed  ┌──────────────────────────────┐  WebSocket  ┌─────────────────────┐
│ tingping-producer│──────────────▶│ @tingping/core (Node)        │────────────▶│ @tingping/web       │
│ @tingping/       │  POST         │   or tingping-core (FastAPI) │  Web Push   │ @tingping/          │
│   producer       │  /dispatch    │ + your DB via 5-method       │  APNs       │   react-native      │
│ (SQLite outbox)  │               │   adapter                    │────────────▶│ @tingping/          │
└──────────────────┘               └──────────────────────────────┘             │   client-core       │
                                                                                └─────────────────────┘
```

## Packages

| Package | Install | What it is |
| --- | --- | --- |
| [`@tingping/core`](npm/core) | `npm i @tingping/core` | server for Node.js (Express, Fastify, Koa, `node:http`) |
| [`tingping-core`](pypi/core) | `pip install "tingping-core[all]"` | server for Python (FastAPI) |
| [`@tingping/producer`](npm/producer) | `npm i @tingping/producer` | send events from Node.js, durably |
| [`tingping-producer`](pypi/producer) | `pip install tingping-producer` | send events from Python, durably, with no dependencies |
| [`@tingping/web`](npm/client-web) | `npm i @tingping/web` | React provider, hook and service worker for browsers |
| [`@tingping/react-native`](npm/client-mobile) | `npm i @tingping/react-native` | React Native provider and hook |
| [`@tingping/client-core`](npm/client-core) | `npm i @tingping/client-core` | framework-neutral client for everything else |

## Five-minute tour

**1. Mount the server** (FastAPI shown here; Node is just as short, see [`npm/core`](npm/core)):

```python
from fastapi import FastAPI
from tingping_core import TingPingEngine, create_router

engine = TingPingEngine(MyDatabaseAdapter(), producer_secrets={"tp_live_key": PRODUCER_SECRET})
app = FastAPI()
app.include_router(create_router(engine, authenticate=my_auth_hook))
```

**2. Connect the app:**

```tsx
<TingPingProvider serverUrl="https://api.example.com/tingping" userId={user.id} authToken={token}>
  <App />
</TingPingProvider>
```

**3. Send from anywhere:**

```python
from tingping_producer import TingPingProducer

producer = TingPingProducer("https://api.example.com/tingping/dispatch", "tp_live_key", PRODUCER_SECRET)
producer.send(tenant_id="comp_99", title="New Sales Invoice", collapse_key="comp_99_sync", collapse_window_ms=3000)
```

A complete, runnable setup is in [`examples/`](examples): a Node server, a FastAPI server, a React app and a Python agent.

## How delivery works

1. A producer signs `POST /dispatch` with HMAC-SHA256. The server checks the signature, the timestamp (±5 min) and the event id (idempotent for 24 h), then answers `202`.
2. Events with a `collapse_key` wait out their window and merge into one notification carrying `collapsed_count`.
3. The server resolves the audience (`user_id`, `tenant_id` and/or `topic`) through your adapter.
4. Each device gets the frame over its open WebSocket. Otherwise it goes through Web Push or APNs if the device supports one. Otherwise it is buffered.
5. Buffered frames are replayed when the device reconnects, and dropped after the event's TTL or once the device ACKs them.

Every rule above is specified in [PROTOCOL.md](PROTOCOL.md).

## What tingping is not

- **Not a hosted service.** You run it.
- **Not Android background delivery without Google.** Android apps receive over the WebSocket while running, so long-lived background delivery needs a foreground service. A custom `PushDriver` can add a wake-up channel of your choice.
- **Not horizontally scaled out of the box.** Sockets and the collapse window live in one process.

## Development

See [CLAUDE.md](CLAUDE.md) for the repository rules (protocol lockstep, zero placeholders, tests with every change) and all commands. In short:

```bash
cd npm && npm ci && npm run build && npm test
cd pypi/core && python -m pytest        # inside a virtualenv with the dev group installed
python -m pytest tests/interop          # Python ⇄ Node end-to-end
```

## License

[Apache License 2.0](LICENSE). Copyright 2026 InnvoSols Technologies; see [NOTICE](NOTICE).
