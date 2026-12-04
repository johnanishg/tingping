import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  captureRawBody,
  computeSignature,
  createTingPingMiddleware,
  createWebSocketHandler,
  InMemoryStorageAdapter,
  TingPingEngine,
  type Authenticate,
} from '../src/index.js';
import { API_KEY, postJson, SECRET, signedDispatch, startServer, TestSocket, type TestServer } from './helpers.js';

let current: TestServer | undefined;

afterEach(async () => {
  await current?.close();
  current = undefined;
});

/** Bearer tokens of the form "user:<id>" identify the user, as a stand-in for JWT verification. */
const bearerAuth: Authenticate = ({ headers, query }) => {
  const header = headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : query.get('access_token');
  if (token === null || token === undefined || !token.startsWith('user:')) return null;
  return { userId: token.slice(5) };
};

describe('HTTP endpoints', () => {
  it('serves /health and reports VAPID as not configured', async () => {
    current = await startServer();
    const health = await fetch(`${current.baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });
    expect(health.headers.get('cache-control')).toBe('no-store');
    const vapid = await fetch(`${current.baseUrl}/vapid-public-key`);
    expect(vapid.status).toBe(404);
    expect(await vapid.json()).toMatchObject({ error: { code: 'NOT_CONFIGURED' } });
  });

  it('serves the VAPID public key when configured', async () => {
    const { generateVapidKeys } = await import('../src/index.js');
    const keys = generateVapidKeys();
    current = await startServer({ vapid: { subject: 'mailto:ops@example.com', ...keys } });
    const response = await fetch(`${current.baseUrl}/vapid-public-key`);
    expect(await response.json()).toEqual({ public_key: keys.publicKey });
  });

  it('returns 404, 405 and 426 with the error envelope', async () => {
    current = await startServer();
    const notFound = await fetch(`${current.baseUrl}/nope`);
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    const wrongMethod = await fetch(`${current.baseUrl}/dispatch`);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('POST');
    const plainWs = await fetch(`${current.baseUrl}/ws`);
    expect(plainWs.status).toBe(426);
    expect(await plainWs.json()).toMatchObject({ error: { code: 'UPGRADE_REQUIRED' } });
  });

  it('rejects oversized register bodies with 413', async () => {
    current = await startServer();
    const response = await fetch(`${current.baseUrl}/devices/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user_id: 'u', platform: 'web', token: 't', device_meta: { pad: 'x'.repeat(70_000) } }),
    });
    expect(response.status).toBe(413);
  });

  it('rejects invalid JSON on register with 400 INVALID_JSON', async () => {
    current = await startServer();
    const response = await fetch(`${current.baseUrl}/devices/register`, { method: 'POST', body: '{oops' });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_JSON' } });
  });

  it('answers 500 INTERNAL_ERROR when the storage adapter throws', async () => {
    const storage = new InMemoryStorageAdapter();
    storage.saveDevice = () => Promise.reject(new Error('db down'));
    current = await startServer({ storage });
    const response = await postJson(`${current.baseUrl}/devices/register`, { user_id: 'u', platform: 'web', token: 't' });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'internal server error' } });
  });
});

describe('client authentication hook', () => {
  it('requires authentication when a hook is configured', async () => {
    current = await startServer({}, { authenticate: bearerAuth });
    const body = { user_id: 'usr_1', platform: 'web', token: 'tok' };
    const anonymous = await postJson(`${current.baseUrl}/devices/register`, body);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
    const impostor = await postJson(`${current.baseUrl}/devices/register`, body, { authorization: 'Bearer user:usr_2' });
    expect(impostor.status).toBe(403);
    const owner = await postJson(`${current.baseUrl}/devices/register`, body, { authorization: 'Bearer user:usr_1' });
    expect(owner.status).toBe(200);
    expect(await owner.json()).toEqual({ status: 'ok', token: 'tok' });
    expect(current.storage.size).toBe(1);
  });

  it('lets only the owner unregister a device', async () => {
    current = await startServer({}, { authenticate: bearerAuth });
    await postJson(`${current.baseUrl}/devices/register`, { user_id: 'usr_1', platform: 'web', token: 'tok' }, { authorization: 'Bearer user:usr_1' });
    const other = await postJson(`${current.baseUrl}/devices/unregister`, { token: 'tok' }, { authorization: 'Bearer user:usr_2' });
    expect(other.status).toBe(200);
    expect(current.storage.size).toBe(1);
    await postJson(`${current.baseUrl}/devices/unregister`, { token: 'tok' }, { authorization: 'Bearer user:usr_1' });
    expect(current.storage.size).toBe(0);
  });

  it('warns once when running without a hook', async () => {
    const warn = vi.fn();
    current = await startServer({ logger: { debug: () => undefined, info: () => undefined, warn, error: () => undefined } });
    await postJson(`${current.baseUrl}/devices/register`, { user_id: 'u', platform: 'web', token: 't1' });
    await postJson(`${current.baseUrl}/devices/register`, { user_id: 'u', platform: 'web', token: 't2' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('UNAUTHENTICATED');
  });

  it('closes WebSockets with 4401 when the hook rejects and accepts the access_token query parameter', async () => {
    current = await startServer({}, { authenticate: bearerAuth });
    await postJson(`${current.baseUrl}/devices/register`, { user_id: 'usr_1', platform: 'web', token: 'dev' }, { authorization: 'Bearer user:usr_1' });
    const rejected = await TestSocket.open(`${current.wsUrl}?user_id=usr_1&device_id=dev`);
    expect(await rejected.closed()).toEqual({ code: 4401, reason: 'UNAUTHENTICATED' });
    const accepted = await TestSocket.open(`${current.wsUrl}?user_id=usr_1&device_id=dev&access_token=user:usr_1`);
    expect(await accepted.next('READY')).toMatchObject({ device_id: 'dev', heartbeat_interval_ms: 25_000 });
    const viaHeader = await TestSocket.open(`${current.wsUrl}?user_id=usr_1&device_id=dev`, { authorization: 'Bearer user:usr_1' });
    await viaHeader.next('READY');
    accepted.close();
    viaHeader.close();
  });

  it('closes with 4401 when the hook throws', async () => {
    current = await startServer({}, { authenticate: () => { throw new Error('jwt lib exploded'); } });
    const socket = await TestSocket.open(`${current.wsUrl}?user_id=u&device_id=d`);
    expect((await socket.closed()).code).toBe(4401);
  });
});

describe('end-to-end delivery over a real socket', () => {
  it('registers, connects, dispatches, ACKs and answers PING', async () => {
    current = await startServer();
    await postJson(`${current.baseUrl}/devices/register`, { user_id: 'usr_101', tenant_id: 'comp_99', platform: 'android', token: 'dev_88' });
    const socket = await TestSocket.open(`${current.wsUrl}?user_id=usr_101&device_id=dev_88`);
    await socket.next('READY');

    const response = await signedDispatch(current.baseUrl, {
      id: 'evt_e2e',
      target: { tenant_id: 'comp_99' },
      notification: { title: 'Payment Received', body: 'Invoice #INV-2045 settled for ₹45,000' },
      data: { voucher_id: 'INV-2045' },
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: 'accepted', event_id: 'evt_e2e' });

    const frame = await socket.next('NOTIFICATION');
    expect(frame).toMatchObject({
      event_id: 'evt_e2e',
      notification: { title: 'Payment Received', body: 'Invoice #INV-2045 settled for ₹45,000', icon: null, click_action: null },
      data: { voucher_id: 'INV-2045' },
    });
    socket.send({ type: 'ACK', message_id: frame.message_id });
    socket.send({ type: 'PING' });
    await socket.next('PONG');
    await current.engine.idle();
    expect((await current.engine.stats()).bufferedFrames).toBe(0);

    const duplicate = await signedDispatch(current.baseUrl, { id: 'evt_e2e', target: { user_id: 'usr_101' }, data: { a: 1 } });
    expect(await duplicate.json()).toEqual({ status: 'duplicate', event_id: 'evt_e2e' });
    socket.close();
  });

  it('delivers messages queued while offline right after reconnecting', async () => {
    current = await startServer();
    await postJson(`${current.baseUrl}/devices/register`, { user_id: 'u', platform: 'android', token: 'd' });
    for (const id of ['first', 'second']) {
      await signedDispatch(current.baseUrl, { id, target: { user_id: 'u' }, notification: { title: id } });
    }
    await current.engine.idle();
    const socket = await TestSocket.open(`${current.wsUrl}?user_id=u&device_id=d`);
    expect((await socket.next('NOTIFICATION', 1)).event_id).toBe('first');
    expect((await socket.next('NOTIFICATION', 2)).event_id).toBe('second');
    socket.close();
  });

  it('closes with 4404 for an unregistered device and 4400 for missing parameters', async () => {
    current = await startServer();
    const unknown = await TestSocket.open(`${current.wsUrl}?user_id=u&device_id=nope`);
    expect(await unknown.closed()).toEqual({ code: 4404, reason: 'DEVICE_NOT_REGISTERED' });
    const missing = await TestSocket.open(`${current.wsUrl}?user_id=u`);
    expect((await missing.closed()).code).toBe(4400);
  });

  it('closes sockets with 1001 on engine shutdown', async () => {
    current = await startServer();
    await postJson(`${current.baseUrl}/devices/register`, { user_id: 'u', platform: 'android', token: 'd' });
    const socket = await TestSocket.open(`${current.wsUrl}?user_id=u&device_id=d`);
    await socket.next('READY');
    await current.engine.close();
    expect((await socket.closed()).code).toBe(1001);
  });
});

describe('integration with an existing HTTP app', () => {
  it('passes non-tingping requests to existing listeners, even after a body parser', async () => {
    const appHits: string[] = [];
    // An "Express-like" app that greedily consumes every request body.
    const app = (req: IncomingMessage, res: ServerResponse): void => {
      req.resume();
      req.on('end', () => {
        appHits.push(req.url ?? '');
        res.end('from app');
      });
    };
    current = await startServer({}, {}, createServer(app));
    const appResponse = await fetch(`${current.baseUrl.replace('/tingping', '')}/api/orders`, { method: 'POST', body: '{}' });
    expect(await appResponse.text()).toBe('from app');
    const tingping = await signedDispatch(current.baseUrl, { id: 'e', target: { user_id: 'u' }, data: { x: 1 } });
    expect(tingping.status).toBe(202);
    expect(appHits).toEqual(['/api/orders']);
  });

  it('works with a custom base path and answers CORS preflights', async () => {
    current = await startServer({}, { basePath: '/push/', cors: { origin: ['https://app.example.com'], credentials: true } });
    expect(current.baseUrl.endsWith('/push/')).toBe(true);
    const base = current.baseUrl.replace(/\/$/, '');
    const preflight = await fetch(`${base}/devices/register`, {
      method: 'OPTIONS',
      headers: { origin: 'https://app.example.com', 'access-control-request-method': 'POST' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('Authorization');
    const health = await fetch(`${base}/health`, { headers: { origin: 'https://evil.example.com' } });
    expect(health.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('destroys upgrades on unrelated paths when nobody else handles them', async () => {
    current = await startServer();
    const url = current.wsUrl.replace('/tingping/ws', '/other');
    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(url);
        ws.once('open', resolve);
        ws.once('error', reject);
      }),
    ).rejects.toBeDefined();
  });
});

describe('middleware mode', () => {
  async function serveMiddleware(useRawBodyCapture: boolean): Promise<{ url: string; close: () => Promise<void>; engine: TingPingEngine }> {
    const engine = new TingPingEngine({
      storage: new InMemoryStorageAdapter(),
      producerSecrets: { [API_KEY]: SECRET },
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    const middleware = createTingPingMiddleware(engine, { basePath: '' });
    // A minimal express-like stack: a JSON body parser, then tingping mounted at /tingping.
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const buffer = Buffer.concat(chunks);
        if (useRawBodyCapture) captureRawBody(req, res, buffer);
        (req as IncomingMessage & { body?: unknown; _body?: boolean }).body = buffer.length ? JSON.parse(buffer.toString()) : {};
        (req as IncomingMessage & { _body?: boolean })._body = true;
        if (!req.url?.startsWith('/tingping')) {
          res.statusCode = 404;
          res.end();
          return;
        }
        req.url = req.url.slice('/tingping'.length) || '/';
        middleware(req, res, (error?: unknown) => {
          res.statusCode = error ? 500 : 404;
          res.end('next');
        });
      });
    });
    const websocket = createWebSocketHandler(engine, { basePath: '/tingping' });
    server.on('upgrade', (req, socket, head) => websocket.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    return {
      engine,
      url: `http://127.0.0.1:${port}/tingping`,
      async close() {
        await engine.close();
        await websocket.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  it('verifies signatures using the captured raw body', async () => {
    const served = await serveMiddleware(true);
    try {
      const response = await signedDispatch(served.url, { id: 'mw', target: { user_id: 'u' }, data: { a: 1 } });
      expect(response.status).toBe(202);
      const register = await postJson(`${served.url}/devices/register`, { user_id: 'u', platform: 'android', token: 'd' });
      expect(register.status).toBe(200);
      const socket = await TestSocket.open(`${served.url.replace('http', 'ws')}/ws?user_id=u&device_id=d`);
      await socket.next('READY');
      socket.close();
    } finally {
      await served.close();
    }
  });

  it('explains how to fix a consumed body instead of failing signature checks', async () => {
    const served = await serveMiddleware(false);
    try {
      const raw = JSON.stringify({ id: 'mw', target: { user_id: 'u' }, data: { a: 1 } });
      const ts = String(Date.now());
      const response = await fetch(`${served.url}/dispatch`, {
        method: 'POST',
        headers: { 'x-api-key': API_KEY, 'x-timestamp': ts, 'x-signature': computeSignature(SECRET, ts, raw) },
        body: raw,
      });
      expect(response.status).toBe(500);
      expect(((await response.json()) as { error: { message: string } }).error.message).toContain('captureRawBody');
      // Register still works from the parsed body.
      const register = await postJson(`${served.url}/devices/register`, { user_id: 'u', platform: 'web', token: 'x' });
      expect(register.status).toBe(200);
    } finally {
      await served.close();
    }
  });
});
