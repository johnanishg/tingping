import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RecentIds,
  TingPingClient,
  webSocketUrl,
  type ConnectionStatus,
  type NotificationFrame,
  type TingPingClientOptions,
} from '../src/index.js';
import { FakeSocket } from './fake-socket.js';

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: any;
}

function fakeFetch(status = 200, body: unknown = { status: 'ok' }): { fetch: typeof fetch; requests: RecordedRequest[]; setStatus(s: number, b?: unknown): void } {
  const requests: RecordedRequest[] = [];
  let currentStatus = status;
  let currentBody = body;
  const impl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requests.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(currentBody), { status: currentStatus, headers: { 'content-type': 'application/json' } });
  };
  return {
    fetch: impl as typeof fetch,
    requests,
    setStatus(s, b) {
      currentStatus = s;
      if (b !== undefined) currentBody = b;
    },
  };
}

function notification(id: string): NotificationFrame {
  return {
    type: 'NOTIFICATION',
    message_id: id,
    event_id: `evt_${id}`,
    collapse_key: null,
    collapsed_count: 1,
    notification: { title: id, body: '', icon: null, click_action: null },
    data: {},
    timestamp: 0,
  };
}

let client: TingPingClient | undefined;

function make(overrides: Partial<TingPingClientOptions> = {}): { client: TingPingClient; statuses: ConnectionStatus[]; requests: RecordedRequest[]; http: ReturnType<typeof fakeFetch> } {
  const http = fakeFetch();
  const statuses: ConnectionStatus[] = [];
  client = new TingPingClient({
    serverUrl: 'https://api.example.com/tingping/',
    userId: 'usr_101',
    tenantId: 'comp_99',
    deviceId: 'dev_88',
    platform: 'android',
    authToken: 'jwt-token',
    createWebSocket: (url, headers) => new FakeSocket(url, headers),
    fetch: http.fetch,
    random: () => 0.5,
    ...overrides,
  });
  client.on('status', (s) => statuses.push(s));
  return { client, statuses, requests: http.requests, http };
}

beforeEach(() => {
  FakeSocket.reset();
  vi.useFakeTimers();
});

afterEach(() => {
  client?.disconnect();
  client = undefined;
  vi.useRealTimers();
});

describe('TingPingClient', () => {
  it('builds WebSocket URLs from http and https bases', () => {
    expect(webSocketUrl('https://api.example.com/tingping/', { user_id: 'u 1', device_id: 'd' })).toBe(
      'wss://api.example.com/tingping/ws?user_id=u+1&device_id=d',
    );
    expect(webSocketUrl('http://localhost:4000/tingping', { a: 'b' })).toBe('ws://localhost:4000/tingping/ws?a=b');
  });

  it('registers with the bearer token, then connects with access_token', async () => {
    const { client, requests, statuses } = make({ topics: ['invoices'], deviceMeta: { os: 'Android 15' } });
    await client.start();
    expect(requests[0]).toEqual({
      url: 'https://api.example.com/tingping/devices/register',
      headers: { 'content-type': 'application/json', authorization: 'Bearer jwt-token' },
      body: {
        user_id: 'usr_101', tenant_id: 'comp_99', platform: 'android', token: 'dev_88', subscription: null,
        topics: ['invoices'], device_meta: { os: 'Android 15' }, encryption_key: null,
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.last.url).toBe('wss://api.example.com/tingping/ws?user_id=usr_101&device_id=dev_88&access_token=jwt-token');
    expect(FakeSocket.last.headers).toBeUndefined();
    FakeSocket.last.serverReady();
    expect(client.status).toBe('open');
    expect(statuses).toEqual(['registering', 'connecting', 'open']);
  });

  it('sends the Authorization header on the socket when asked (React Native)', async () => {
    const { client } = make({ sendAuthHeaderOnSocket: true, authToken: async () => 'fresh' });
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.last.headers).toEqual({ authorization: 'Bearer fresh' });
  });

  it('ACKs every notification and emits each message id once', async () => {
    const { client } = make();
    const seen: string[] = [];
    client.on('notification', (f) => seen.push(f.message_id));
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.last;
    socket.serverReady();
    socket.serverSend(notification('m1'));
    socket.serverSend(notification('m2'));
    socket.serverSend(notification('m1'));
    expect(seen).toEqual(['m1', 'm2']);
    expect(socket.sentOfType('ACK').map((f) => f.message_id)).toEqual(['m1', 'm2', 'm1']);
  });

  it('pings on the interval announced by READY and reconnects when PONG is missing', async () => {
    const { client } = make({ pongTimeoutMs: 10_000 });
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeSocket.last;
    first.serverReady(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(first.sentOfType('PING')).toHaveLength(1);
    first.serverSend({ type: 'PONG' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(first.sentOfType('PING')).toHaveLength(2);
    // No answer this time: the deadline is 10 s after this PING even though more PINGs follow.
    await vi.advanceTimersByTimeAsync(9_999);
    expect(first.closedWith).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.closedWith?.code).toBe(4000);
    expect(client.status).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('gives up on a socket that never sends READY', async () => {
    const { client } = make();
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.last.serverOpen();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeSocket.last.closedWith?.code).toBe(4000);
    expect(client.status).toBe('reconnecting');
  });

  it('reconnects with jittered exponential backoff and resets it after READY', async () => {
    const { client } = make({ random: () => 0.5 });
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    const delays: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const before = FakeSocket.instances.length;
      FakeSocket.last.serverClose(1006);
      let waited = 0;
      while (FakeSocket.instances.length === before) {
        await vi.advanceTimersByTimeAsync(250);
        waited += 250;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000]);
    // A successful READY resets the schedule: the next reconnect waits 1 s again.
    FakeSocket.last.serverReady();
    FakeSocket.last.serverClose(1001);
    const before = FakeSocket.instances.length;
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeSocket.instances).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.instances).toHaveLength(before + 1);
  });

  it('stops on 4401/4403 with the unauthorized status', async () => {
    const { client } = make();
    const errors: string[] = [];
    client.on('error', (e) => errors.push(e.code));
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.last.serverClose(4401, 'UNAUTHENTICATED');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.status).toBe('unauthorized');
    expect(FakeSocket.instances).toHaveLength(1);
    expect(errors).toEqual(['UNAUTHENTICATED']);
  });

  it('re-registers once on 4404 and gives up on a second 4404', async () => {
    const { client, requests } = make();
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.last.serverClose(4404, 'DEVICE_NOT_REGISTERED');
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.map((r) => r.url)).toEqual(['https://api.example.com/tingping/devices/register']);
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.last.serverClose(4404, 'DEVICE_NOT_REGISTERED');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.status).toBe('closed');
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('reports registration auth failures and does not connect', async () => {
    const { client, http } = make();
    http.setStatus(401, { error: { code: 'UNAUTHENTICATED', message: 'authentication required' } });
    const errors: Array<[string, number | undefined]> = [];
    client.on('error', (e) => errors.push([e.code, e.status]));
    await client.start();
    expect(client.status).toBe('unauthorized');
    expect(errors).toEqual([['UNAUTHENTICATED', 401]]);
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it('still connects when registration fails for transient reasons', async () => {
    const { client, http } = make();
    http.setStatus(503, { error: { code: 'SHUTTING_DOWN', message: 'later' } });
    await client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('disconnect() stops reconnecting; reconnectNow() skips the backoff', async () => {
    const { client } = make();
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.last.serverClose(1006);
    expect(client.status).toBe('reconnecting');
    client.reconnectNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances).toHaveLength(2);
    client.disconnect();
    expect(FakeSocket.last.closedWith?.code).toBe(1000);
    expect(client.status).toBe('closed');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('unregister() disconnects and removes the device', async () => {
    const { client, requests } = make();
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    await client.unregister();
    expect(requests.at(-1)).toMatchObject({ url: 'https://api.example.com/tingping/devices/unregister', body: { token: 'dev_88' } });
    expect(client.status).toBe('closed');
  });

  it('updateSubscription() re-registers with the new subscription', async () => {
    const { client, requests } = make({ platform: 'web' });
    const subscription = { endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } };
    await client.updateSubscription(subscription);
    expect(requests[0]?.body.subscription).toEqual(subscription);
  });

  it('isolates listener errors from the state machine', async () => {
    const { client } = make();
    client.on('notification', () => {
      throw new Error('app bug');
    });
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.last.serverReady();
    expect(() => FakeSocket.last.serverSend(notification('x'))).not.toThrow();
    expect(client.status).toBe('open');
  });

  it('requires serverUrl, userId and deviceId', () => {
    expect(() => new TingPingClient({ serverUrl: '', userId: 'u', deviceId: 'd', platform: 'web' })).toThrow(TypeError);
  });
});

describe('RecentIds', () => {
  it('forgets the oldest ids beyond capacity', () => {
    const ids = new RecentIds(2);
    expect(ids.seen('a')).toBe(false);
    expect(ids.seen('b')).toBe(false);
    expect(ids.seen('a')).toBe(true);
    expect(ids.seen('c')).toBe(false);
    expect(ids.seen('a')).toBe(false);
    expect(ids.size).toBe(2);
  });
});
