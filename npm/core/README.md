# @tingping/core

The tingping push server for Node.js. It attaches to your existing HTTP server (Express, Fastify, Koa or plain `node:http`). It keeps device registrations in **your** database through a five-method adapter, accepts HMAC-signed events from producers, collapses bursts, and delivers over:

- **WebSocket** with store-and-forward: frames wait for offline devices and are re-sent until acknowledged;
- **Web Push** with VAPID, so browsers get notifications while the tab is closed;
- **APNs** directly, over HTTP/2 with a `.p8` token key;
- Android and React Native clients over the same WebSocket, with no Firebase project.

It speaks the same [wire protocol](https://github.com/johnanishg/tingping/blob/main/PROTOCOL.md) as the Python server `tingping-core`.

```bash
npm install @tingping/core
```

Requires Node.js 22.13+.

## Quick start

```ts
import { createServer } from 'node:http';
import express from 'express';
import { attachTingPing, InMemoryStorageAdapter, TingPingEngine } from '@tingping/core';

const engine = new TingPingEngine({
  storage: new InMemoryStorageAdapter(),        // swap for your database adapter (below)
  producerSecrets: { tp_live_key: process.env.TINGPING_PRODUCER_SECRET! },
  vapid: {
    subject: 'mailto:ops@example.com',
    publicKey: process.env.VAPID_PUBLIC_KEY!,
    privateKey: process.env.VAPID_PRIVATE_KEY!,
  },
});

const app = express();
const server = createServer(app);
attachTingPing({
  httpServer: server,
  engine,
  // Return the caller's identity, or null to reject. Browsers send the token as a header;
  // WebSocket handshakes from browsers send it as ?access_token=.
  authenticate: async ({ headers, query }) => {
    const token = headers.authorization?.replace(/^Bearer /, '') ?? query.get('access_token');
    const user = token ? await verifySessionToken(token) : null;   // your existing auth
    return user ? { userId: user.id, tenantId: user.orgId } : null;
  },
  cors: { origin: ['https://app.example.com'] },
});
server.listen(3000);
```

`verifySessionToken` stands for your own auth. Generate a VAPID key pair once and keep it in your secrets:

```bash
node -e "import('@tingping/core').then(m => console.log(m.generateVapidKeys()))"
```

`attachTingPing` handles everything under `/tingping` (change it with `basePath`) before your framework sees the request, and passes every other request through untouched. If your own middleware must run first, use `createTingPingMiddleware(engine, { basePath: '' })` together with `createWebSocketHandler`. Mount it before any body parser, or parse with `express.json({ verify: captureRawBody })`, because `POST /dispatch` verifies the raw bytes.

### Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/tingping/health` | none | liveness |
| `GET` | `/tingping/vapid-public-key` | none | the browser's `applicationServerKey` |
| `POST` | `/tingping/devices/register` | `authenticate` | upsert a device |
| `POST` | `/tingping/devices/unregister` | `authenticate` | remove a device |
| `POST` | `/tingping/dispatch` | HMAC (`X-API-Key`, `X-Timestamp`, `X-Signature`) | producers send events |
| `WS` | `/tingping/ws?user_id=…&device_id=…` | `authenticate` | live delivery |

Without `authenticate`, the server trusts the `user_id` the client sends and logs one `UNAUTHENTICATED` warning. Use that only for local development.

## Your database: the storage adapter

```ts
import type { DeviceRegistration, PushStorageAdapter } from '@tingping/core';

class PostgresAdapter implements PushStorageAdapter {
  constructor(private readonly db: Pool) {}
  async saveDevice(record: DeviceRegistration) { /* upsert by record.token */ }
  async removeDevice(token: string) { /* unknown tokens are not an error */ }
  async getDevicesByUserId(userId: string) { return []; }
  async getDevicesByTenantId(tenantId: string) { return []; }
  async getDevicesByTopic(topic: string) { return []; }
}
```

A complete adapter is in [`examples/node-server`](https://github.com/johnanishg/tingping/tree/main/examples/node-server). Check yours against the reference behaviour with the conformance suite:

```ts
import { describe, it } from 'vitest';
import { adapterConformanceCases } from '@tingping/core/testing';

describe('PostgresAdapter', () => {
  for (const testCase of adapterConformanceCases(() => makeEmptyAdapter())) it(testCase.name, testCase.run);
});
```

## Sending

Producers on other machines use [`@tingping/producer`](https://www.npmjs.com/package/@tingping/producer) or the Python `tingping-producer`. Both sign requests and survive outages. Code inside the server process can call the engine directly:

```ts
await engine.send({ userId: 'usr_101', title: 'Payment received', body: '₹4,200 from Acme', data: { route: '/payments/88' } });
await engine.send({ tenantId: 'comp_99', title: 'New invoice', collapseKey: 'comp_99_sync', collapseWindowMs: 3000 });
await engine.send({ topic: 'maintenance', data: { type: 'SCHEDULE_CHANGED' } });   // data-only
```

Given together, `userId`, `tenantId` and `topic` narrow the audience. For example, `tenantId` plus `topic` means devices in that tenant that subscribed to that topic.

## APNs

```ts
import { readFileSync } from 'node:fs';

const engine = new TingPingEngine({
  storage,
  apns: {
    teamId: 'ABCDE12345',
    keyId: 'KEY1234567',
    privateKey: readFileSync('AuthKey_KEY1234567.p8', 'utf8'),
    bundleId: 'com.example.app',
    environment: 'production',      // 'sandbox' for development builds
  },
});
```

iOS devices that register a hex APNs device token get pushes through Apple when they are not connected. Other iOS registrations are WebSocket-only. If a device also registers an `encryptionKey`, the APNs payload is sealed with AES-256-GCM (field `tp_enc`) for its Notification Service Extension, so Apple sees only ciphertext.

## Events and stats

```ts
engine.on('delivered', ({ messageId, token, channel }) => metrics.increment(`push.delivered.${channel}`));
engine.on('pruned', ({ token, reason }) => log.info('removed dead device', token, reason));
const { connectedDevices, bufferedFrames } = await engine.stats();
```

The events are `accepted`, `delivered`, `buffered`, `acked`, `pruned`, `connected`, `disconnected` and `error`.

## Scaling

WebSocket sessions, the collapse window and the default offline buffer live in process memory. Run a single engine process (no cluster mode). Pass your own `offlineStore` if buffered frames must survive restarts. Call `await engine.close()` on shutdown: sockets close with 1001, and clients reconnect with backoff.

## License

Apache License 2.0. Copyright 2026 InnvoSols Technologies. The `LICENSE` and `NOTICE` files ship with the package.
