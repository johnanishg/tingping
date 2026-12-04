# tingping-producer

Send push events to a tingping server from scripts, workers, desktop agents and web backends, without losing them when the network or the server is down.

Every `send()` is written to a local SQLite outbox **before** any network I/O. A background worker then delivers the events strictly in order, signs each request with HMAC-SHA256 and retries with jittered exponential backoff until the server accepts it. Events survive crashes and restarts. If an event cannot be delivered, it waits on disk until the next run.

Standard library only: no dependencies. Requires Python 3.10+. Works with the Python (`tingping-core`) and Node (`@tingping/core`) servers.

```bash
pip install tingping-producer
```

## Quick start

```python
from tingping_producer import TingPingProducer

producer = TingPingProducer(
    "https://api.example.com/tingping/dispatch",
    api_key="tp_live_key",
    api_secret="a-long-random-secret",       # the server's producer_secrets["tp_live_key"]
    sqlite_path="tingping_outbox.db",
)

event_id = producer.send(
    tenant_id="comp_99",
    title="New Sales Invoice",
    body="Voucher #1042 synced from local agent",
    data={"route": "/vouchers/1042"},
    collapse_key="comp_99_sync",
    collapse_window_ms=3000,
)

producer.close(flush_timeout=5)   # wait up to 5 s for the outbox to drain; anything left is sent next run
```

`send()` returns as soon as the event is on disk. Delivery happens on a daemon thread. The producer is also a context manager (`with TingPingProducer(...) as producer:`).

### asyncio

```python
from tingping_producer import AsyncTingPingProducer

producer = AsyncTingPingProducer(endpoint, api_key="tp_live_key", api_secret=secret)

producer.send(user_id="usr_101", data={"sync_type": "RECEIPT"})   # not a coroutine: durable on return
await producer.flush(timeout=10)                                  # True once the outbox is empty
await producer.close()
```

Delivery runs as a task on the running event loop. HTTP calls go through `asyncio.to_thread`, unless you pass an async `transport`.

## What `send()` accepts

| Argument | |
| --- | --- |
| `user_id`, `tenant_id`, `topic` | the audience; at least one is required. Given together they narrow it: `tenant_id` + `topic` means devices in that tenant subscribed to that topic |
| `title`, `body`, `icon`, `click_action` | the visible notification; `body`, `icon` and `click_action` need a `title` |
| `data` | a JSON object handed to the app; a `title` or non-empty `data` is required |
| `collapse_key`, `collapse_window_ms` | events with the same key inside the window merge into one notification ("5 new events") |
| `ttl_seconds` | how long the server buffers the event for offline devices (0 = deliver now or never) |
| `priority` | `"high"` or `"normal"` |
| `event_id` | your own idempotency key; defaults to `evt_<ULID>` |

Invalid input raises `ValueError` (or `TypeError` for data JSON cannot represent) from `send()` itself, so nothing bad reaches the outbox.

## Delivery rules

- **Strict FIFO.** Only the oldest pending event is in flight. Later events wait behind it, so the server always sees events in the order they were sent.
- **Responses:**
  - 2xx is delivered and the event is removed.
  - 401, 408, 425, 429 and 5xx, network errors and timeouts are retried.
  - Any other 4xx is a permanent rejection: the event becomes a **dead letter** and the queue moves on.
- **Backoff:**
  - The delay starts at 1 s, doubles up to 60 s, and is jittered ±20%.
  - A `Retry-After` header is honoured, up to the same 60 s cap.
  - Pass `backoff=BackoffConfig(...)` to change these values, and `max_attempts=N` to dead-letter an event after N failures (the default 0 retries forever).
- **Idempotent.** Every retry carries the same event id, and the server drops an id it has already accepted within the last 24 hours. A crash between "server accepted" and "row deleted" therefore does not produce a second notification.
- **Fresh signatures.** Each attempt is signed with the current time, so events that waited days in the outbox are still inside the server's ±5 minute window.

## Operating it

```python
producer.stats()                 # ProducerStats(pending=3, dead=0)
producer.wake()                  # skip the current backoff wait, e.g. when connectivity returns
producer.dead_letters()          # [OutboxRow(event_id=..., last_error='HTTP 400 VALIDATION_ERROR', ...)]
producer.retry_dead_letters()    # move them back to the end of the queue
producer.purge_dead_letters()
producer.stop(); producer.start()
```

Callbacks run on the delivery worker after each outcome is recorded:

```python
TingPingProducer(
    endpoint, api_key=key, api_secret=secret,
    on_delivered=lambda event_id: print("delivered", event_id),
    on_retry=lambda row, reason, delay_ms: print("retrying", row.event_id, reason, "in", delay_ms, "ms"),
    on_dead_letter=lambda row, reason: print("gave up on", row.event_id, reason),
)
```

The outbox schema is identical to the npm producer's. Point both at the same file only if they never run at the same time.

## License

Apache License 2.0. Copyright 2026 InnvoSols Technologies. The `LICENSE` and `NOTICE` files ship with the package.
