import { act, cleanup, render, waitFor } from '@testing-library/react';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { attachTingPing, InMemoryStorageAdapter, TingPingEngine, type Authenticate } from '@tingping/core';
import type { WebSocketLike } from '@tingping/client-core';
import { TingPingProvider, useTingPing, type TingPingContextValue } from '../src/provider.js';
import { memoryStorage } from './helpers.js';
import { mock, Platform } from './react-native-mock.js';

/** The React Native provider against the real @tingping/core server over real sockets. */

const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  cleanup();
  for (const fn of cleanups.splice(0).reverse()) await fn();
  mock.reset();
});

// Header-only auth: proves the socket handshake carries Authorization like React Native's WebSocket does.
const headerOnly: Authenticate = ({ headers }) => {
  const token = headers.authorization?.replace(/^Bearer /, '');
  return token?.startsWith('jwt:') ? { userId: token.slice(4) } : null;
};

async function startServer() {
  const engine = new TingPingEngine({ storage: new InMemoryStorageAdapter(), logger: silent });
  const server = createServer();
  const attachment = attachTingPing({ httpServer: server, engine, authenticate: headerOnly });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(async () => {
    await engine.close();
    await attachment.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { engine, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/tingping` };
}

const createWebSocket = (url: string, headers?: Record<string, string>): WebSocketLike =>
  new WebSocket(url, headers === undefined ? undefined : { headers }) as unknown as WebSocketLike;

let ctx: TingPingContextValue | undefined;
function Probe(): null {
  ctx = useTingPing();
  return null;
}

describe('React Native provider ↔ server', () => {
  it('delivers live, buffers while backgrounded and flushes on foreground', async () => {
    Platform.OS = 'android';
    const { engine, url } = await startServer();
    render(
      <TingPingProvider
        serverUrl={url}
        userId="usr_7"
        authToken="jwt:usr_7"
        storage={memoryStorage()}
        disconnectInBackground
        clientOptions={{ createWebSocket, backoff: { initialMs: 20, maxMs: 50 } }}
      >
        <Probe />
      </TingPingProvider>,
    );
    await waitFor(() => expect(ctx?.status).toBe('open'), { timeout: 5000 });
    const deviceId = ctx?.deviceId;
    expect(deviceId).toMatch(/^android_/);
    expect(engine.isConnected(deviceId!)).toBe(true);

    await engine.send({ userId: 'usr_7', title: 'Live', body: 'one' });
    await waitFor(() => expect(ctx?.lastNotification?.notification?.title).toBe('Live'));

    act(() => mock.setAppState('background'));
    await waitFor(() => expect(engine.isConnected(deviceId!)).toBe(false));
    await engine.send({ userId: 'usr_7', title: 'Queued', body: 'two', ttlSeconds: 60 });
    expect(ctx?.notifications).toHaveLength(1);

    act(() => mock.setAppState('active'));
    await waitFor(() => expect(ctx?.lastNotification?.notification?.title).toBe('Queued'), { timeout: 5000 });
    expect(ctx?.notifications.map((f) => f.notification?.title)).toEqual(['Queued', 'Live']);
    // Both frames were ACKed, so the server's buffer is empty.
    await waitFor(async () => expect((await engine.stats()).bufferedFrames).toBe(0));
  });

  it('is rejected without the auth header', async () => {
    const { url } = await startServer();
    render(
      <TingPingProvider serverUrl={url} userId="usr_7" deviceId="dev_x" clientOptions={{ createWebSocket }}>
        <Probe />
      </TingPingProvider>,
    );
    await waitFor(() => expect(ctx?.status).toBe('unauthorized'), { timeout: 5000 });
  });
});
