import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { attachTingPing, InMemoryStorageAdapter, TingPingEngine, type Authenticate } from '@tingping/core';
import { TingPingClient, type NotificationFrame, type WebSocketLike } from '../src/index.js';

/** The client against the real @tingping/core server over real sockets. */

const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const auth: Authenticate = ({ headers, query }) => {
  const token = headers.authorization?.replace(/^Bearer /, '') ?? query.get('access_token');
  return token?.startsWith('jwt:') ? { userId: token.slice(4) } : null;
};

async function startServer(): Promise<{ engine: TingPingEngine; url: string; sockets: Socket[] }> {
  const engine = new TingPingEngine({ storage: new InMemoryStorageAdapter(), logger: silent });
  const server = createServer();
  const attachment = attachTingPing({ httpServer: server, engine, authenticate: auth });
  const sockets: Socket[] = [];
  server.on('upgrade', (_req, socket) => sockets.push(socket as Socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(async () => {
    await engine.close();
    await attachment.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { engine, sockets, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/tingping` };
}

const createWebSocket = (url: string, headers?: Record<string, string>): WebSocketLike =>
  new WebSocket(url, headers === undefined ? undefined : { headers }) as unknown as WebSocketLike;

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('client ↔ server', () => {
  it('registers, connects, receives, ACKs and survives a network drop', async () => {
    const { engine, url, sockets } = await startServer();
    const received: NotificationFrame[] = [];
    const client = new TingPingClient({
      serverUrl: url,
      userId: 'usr_101',
      deviceId: 'dev_88',
      platform: 'android',
      authToken: 'jwt:usr_101',
      createWebSocket,
      backoff: { initialMs: 20, maxMs: 50 },
    });
    cleanups.push(() => client.disconnect());
    client.on('notification', (f) => received.push(f));
    await client.start();
    await waitFor(() => client.status === 'open');

    await engine.send({ userId: 'usr_101', title: 'Payment Received', data: { amount: 45000 } });
    await waitFor(() => received.length === 1);
    expect(received[0]).toMatchObject({ notification: { title: 'Payment Received' }, data: { amount: 45000 } });
    // The client ACKed it, so nothing stays buffered on the server.
    let buffered = -1;
    await waitFor(() => {
      void engine.stats().then((s) => (buffered = s.bufferedFrames));
      return buffered === 0;
    });

    // Drop the TCP connection under the socket; the client must notice and reconnect.
    for (const socket of sockets) socket.destroy();
    await waitFor(() => client.status !== 'open');
    await engine.send({ id: 'evt_during_outage', userId: 'usr_101', title: 'sent during the outage' });
    await waitFor(() => client.status === 'open');
    await waitFor(() => received.some((f) => f.event_id === 'evt_during_outage'));
    expect(received.filter((f) => f.event_id === 'evt_during_outage')).toHaveLength(1);
  });

  it('flushes messages sent while the client was offline', async () => {
    const { engine, url } = await startServer();
    const received: string[] = [];
    const client = new TingPingClient({
      serverUrl: url,
      userId: 'usr_7',
      deviceId: 'dev_7',
      platform: 'web',
      authToken: 'jwt:usr_7',
      createWebSocket,
    });
    cleanups.push(() => client.disconnect());
    client.on('notification', (f) => received.push(f.event_id));
    await client.register();
    await engine.send({ id: 'evt_offline_1', userId: 'usr_7', title: 'one' });
    await engine.send({ id: 'evt_offline_2', userId: 'usr_7', title: 'two' });
    await engine.idle();
    client.connect();
    await waitFor(() => received.length === 2);
    expect(received).toEqual(['evt_offline_1', 'evt_offline_2']);
    await waitFor(() => client.status === 'open');
  });

  it('ends up unauthorized with a bad token', async () => {
    const { url } = await startServer();
    const client = new TingPingClient({
      serverUrl: url,
      userId: 'usr_1',
      deviceId: 'dev_1',
      platform: 'android',
      authToken: 'garbage',
      createWebSocket,
    });
    cleanups.push(() => client.disconnect());
    await client.start();
    expect(client.status).toBe('unauthorized');
  });

  it('re-registers after a 4404 (registration lost on the server) and recovers', async () => {
    const { engine, url } = await startServer();
    const client = new TingPingClient({
      serverUrl: url,
      userId: 'usr_9',
      deviceId: 'dev_9',
      platform: 'android',
      authToken: 'jwt:usr_9',
      createWebSocket,
    });
    cleanups.push(() => client.disconnect());
    // Connect without registering first: the server answers 4404, the client registers and retries.
    client.connect();
    await waitFor(() => client.status === 'open');
    expect(engine.isConnected('dev_9')).toBe(true);
  });
});
