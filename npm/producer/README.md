# @tingping/producer

Send push events to a tingping server from Node.js services, workers, CLIs and Electron apps, without losing them when the network or the server is down.

Every `send()` is written to a local SQLite outbox **before** any network I/O. The producer then delivers events strictly in order, signs each request with HMAC-SHA256 and retries with jittered exponential backoff until the server accepts it. Events survive crashes and restarts.

It uses the built-in `node:sqlite` (Node.js 22.13+) by default, or any database with the same synchronous API, such as `better-sqlite3`. It works with the Node (`@tingping/core`) and Python (`tingping-core`) servers. The outbox file format is the same as the Python `tingping-producer`'s.

```bash
npm install @tingping/producer
```

## Quick start

```ts
import { TingPingProducer } from '@tingping/producer';

const producer = new TingPingProducer({
  endpoint: 'https://api.example.com/tingping/dispatch',
  apiKey: 'tp_live_key',
  apiSecret: process.env.TINGPING_PRODUCER_SECRET!,   // the server's producerSecrets.tp_live_key
  sqlitePath: './tingping_outbox.db',
});

const eventId = producer.send({
  tenantId: 'comp_99',
  title: 'New Sales Invoice',
  body: 'Voucher #1042 synced from local agent',
  data: { route: '/vouchers/1042' },
  collapseKey: 'comp_99_sync',
  collapseWindowMs: 3000,
});

// On shutdown: wait up to 5 s for the outbox to drain; anything left is sent on the next start.
await producer.close({ flushTimeoutMs: 5000 });
```

`send()` is synchronous: when it returns, the event is on disk.

## What `send()` accepts

| Field | |
| --- | --- |
| `userId`, `tenantId`, `topic` | the audience; at least one is required. Given together they narrow it |
| `title`, `body`, `icon`, `clickAction` | the visible notification; `body`, `icon` and `clickAction` need a `title` |
| `data` | a JSON object for the app; a `title` or non-empty `data` is required |
| `collapseKey`, `collapseWindowMs` | events with the same key inside the window merge into one notification |
| `ttlSeconds` | how long the server buffers the event for offline devices (0 = now or never) |
| `priority` | `'high'` or `'normal'` |
| `id` | your own idempotency key; defaults to `evt_<ULID>` |

Invalid input throws from `send()` itself, so nothing invalid reaches the outbox.

## Delivery rules

- **Strict FIFO.** Only the oldest pending event is in flight, so the server sees events in the order you sent them.
- **Responses:**
  - 2xx is delivered.
  - 401, 408, 425, 429 and 5xx, network errors and timeouts are retried.
  - Any other 4xx becomes a **dead letter**, and the queue moves on.
- **Backoff:**
  - The delay starts at 1 s, doubles up to 60 s, and is jittered ±20%.
  - `Retry-After` is honoured, up to the same cap.
  - Configure this with `backoff: { initialMs, multiplier, maxMs, jitter }`, and set `maxAttempts` to dead-letter an event after N failures (the default 0 retries forever).
- **Idempotent.** Retries reuse the event id, and the server drops an id it has already accepted within the last 24 hours.
- **Fresh signatures.** Each attempt is signed with the current time, so old events still pass the server's ±5 minute window.

## Operating it

```ts
producer.stats();               // { pending: 3, dead: 0 }
producer.wake();                // skip the current backoff wait, e.g. when connectivity returns
producer.deadLetters();         // [{ eventId, lastError: 'HTTP 400 VALIDATION_ERROR', ... }]
producer.retryDeadLetters();    // move them back to the end of the queue
producer.purgeDeadLetters();
producer.stop(); producer.start();
await producer.flush(10_000);   // true once the outbox is empty
```

Hooks: `onDelivered(eventId)`, `onRetry(row, reason, delayMs)` and `onDeadLetter(row, reason)`. Pass `database` to use your own SQLite handle (it is left open on `close()`), and `fetch` to use your own HTTP client.

## License

Apache License 2.0. Copyright 2026 InnvoSols Technologies. The `LICENSE` and `NOTICE` files ship with the package.
