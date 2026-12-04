# @tingping/client-core

The framework-neutral tingping client: device registration, the WebSocket connection with heartbeats and jittered reconnects, ACKs, and de-duplication. [`@tingping/web`](https://www.npmjs.com/package/@tingping/web) and [`@tingping/react-native`](https://www.npmjs.com/package/@tingping/react-native) are built on it. Use it directly for Vue, Svelte, Angular, plain JavaScript, Electron, or Node.js services that need to receive notifications.

```bash
npm install @tingping/client-core
```

## Usage

```ts
import { TingPingClient, randomDeviceId } from '@tingping/client-core';

const client = new TingPingClient({
  serverUrl: 'https://api.example.com/tingping',
  userId: currentUser.id,
  deviceId: localStorage.getItem('tp_device') ?? randomDeviceId('web'),   // keep it stable per device
  platform: 'web',
  authToken: () => session.accessToken,          // a string or a function returning a fresh token
  topics: ['payments'],
});

client.on('notification', (frame) => {
  console.log(frame.notification?.title, frame.data);   // already ACKed and de-duplicated
});
client.on('status', (status) => console.log(status));   // idle | registering | connecting | open | reconnecting | unauthorized | closed
client.on('error', (error) => console.warn(error.code, error.message));

await client.start();        // registers the device, then connects
// on logout:
await client.unregister();   // removes the device and disconnects
```

Under Node.js, pass a WebSocket implementation, for example the `ws` package:

```ts
import WebSocket from 'ws';

new TingPingClient({
  ...options,
  createWebSocket: (url, headers) => new WebSocket(url, headers === undefined ? undefined : { headers }),
  sendAuthHeaderOnSocket: true,
});
```

## Behaviour

- **Auth.** The token goes in `Authorization: Bearer …` on HTTP requests. Browsers cannot set headers on a WebSocket, so the handshake carries it as `?access_token=…`. With `sendAuthHeaderOnSocket: true` (React Native, Node.js) the handshake sends the header instead.
- **Reconnects.** After a dropped connection the client waits 1 s, doubling up to 30 s, jittered ±20%. `reconnectNow()` skips the wait.
- **Rejections.** A 4401/4403 close or a 401/403 response stops the client with status `unauthorized`, with no retry loop. A 4404 close (device unknown) triggers a fresh registration.
- **Heartbeat.** The client PINGs on the server's announced interval and reconnects when the server goes quiet.
- **Exactly-once display.** Every NOTIFICATION frame is ACKed, and the ids of recent frames are remembered, so a frame re-sent after a reconnect is not shown twice.

## License

Apache License 2.0. Copyright 2026 InnvoSols Technologies. The `LICENSE` and `NOTICE` files ship with the package.
