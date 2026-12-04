import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InMemoryStorageAdapter,
  TingPingEngine,
  type DeviceRegistration,
  type DriverResult,
  type NotificationFrame,
  type PushContext,
  type PushDriver,
  type TingPingEngineOptions,
} from '../src/index.js';
import { device, FakeTransport } from './helpers.js';

const silentLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

class FakeDriver implements PushDriver {
  readonly name = 'fake';
  readonly calls: Array<{ device: DeviceRegistration; frame: NotificationFrame; context: PushContext }> = [];
  result: DriverResult | Error = { status: 'delivered' };

  constructor(private readonly platform: DeviceRegistration['platform'] = 'ios') {}

  supports(d: DeviceRegistration): boolean {
    return d.platform === this.platform;
  }

  send(d: DeviceRegistration, frame: NotificationFrame, context: PushContext): Promise<DriverResult> {
    this.calls.push({ device: d, frame, context });
    if (this.result instanceof Error) return Promise.reject(this.result);
    return Promise.resolve(this.result);
  }
}

let engine: TingPingEngine;
let storage: InMemoryStorageAdapter;
let clock: number;

function makeEngine(options: Partial<TingPingEngineOptions> = {}): TingPingEngine {
  storage = new InMemoryStorageAdapter();
  engine = new TingPingEngine({ storage, logger: silentLogger, now: () => clock, ...options });
  return engine;
}

async function connect(userId: string, deviceId: string, identity: { userId: string } | null = null): Promise<FakeTransport> {
  const transport = new FakeTransport();
  await engine.acceptConnection(transport, { userId, deviceId }, identity);
  return transport;
}

function note(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, target: { user_id: 'usr_1' }, notification: { title: `title ${id}` }, ...extra };
}

beforeEach(() => {
  clock = 1_735_689_600_000;
});

afterEach(async () => {
  vi.useRealTimers();
  await engine?.close();
});

describe('device registration', () => {
  it('stores a camelCase record stamped with updatedAt', async () => {
    makeEngine();
    const record = await engine.registerDevice(
      { user_id: 'usr_1', tenant_id: 'comp_1', platform: 'web', token: 'tok', topics: ['a', 'a', 'b'], device_meta: { os: 'x' } },
      null,
    );
    expect(record).toEqual({
      userId: 'usr_1', tenantId: 'comp_1', platform: 'web', token: 'tok', subscription: null,
      topics: ['a', 'b'], deviceMeta: { os: 'x' }, encryptionKey: null, updatedAt: clock,
    });
    expect(await storage.getDevicesByUserId('usr_1')).toEqual([record]);
  });

  it('rejects a user_id that differs from the authenticated identity', async () => {
    makeEngine();
    await expect(
      engine.registerDevice({ user_id: 'usr_2', platform: 'web', token: 't' }, { userId: 'usr_1' }),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(storage.size).toBe(0);
  });

  it('rejects a tenant_id that differs from the identity and fills it in when omitted', async () => {
    makeEngine();
    await expect(
      engine.registerDevice({ user_id: 'u', tenant_id: 'other', platform: 'web', token: 't' }, { userId: 'u', tenantId: 'mine' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const record = await engine.registerDevice({ user_id: 'u', platform: 'web', token: 't' }, { userId: 'u', tenantId: 'mine' });
    expect(record.tenantId).toBe('mine');
  });

  it('propagates validation errors', async () => {
    makeEngine();
    await expect(engine.registerDevice({ user_id: 'u', platform: 'pc', token: 't' }, null)).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  });

  it('unregister only removes devices owned by the identity', async () => {
    makeEngine();
    await storage.saveDevice(device({ userId: 'owner', token: 'tok' }));
    await engine.unregisterDevice({ token: 'tok' }, { userId: 'intruder' });
    expect(storage.size).toBe(1);
    await engine.unregisterDevice({ token: 'tok' }, { userId: 'owner' });
    expect(storage.size).toBe(0);
  });

  it('unregister discards buffered frames and closes sessions', async () => {
    makeEngine();
    await storage.saveDevice(device());
    await engine.dispatch(note('e1'));
    await engine.idle();
    expect((await engine.stats()).bufferedFrames).toBe(1);
    const transport = await connect('usr_1', 'dev_1');
    await engine.unregisterDevice({ token: 'dev_1' }, null);
    expect(transport.closed).toEqual({ code: 1000, reason: 'UNREGISTERED' });
    expect((await engine.stats()).bufferedFrames).toBe(0);
  });

  it('closes the previous owner\'s sessions when a token changes owner', async () => {
    makeEngine();
    await engine.registerDevice({ user_id: 'alice', platform: 'android', token: 'shared' }, null);
    const alice = await connect('alice', 'shared');
    await engine.registerDevice({ user_id: 'bob', platform: 'android', token: 'shared' }, null);
    expect(alice.closed?.code).toBe(4403);
  });

  it('never flushes frames buffered for a previous owner', async () => {
    makeEngine();
    await engine.registerDevice({ user_id: 'alice', platform: 'android', token: 'shared' }, null);
    await engine.dispatch({ id: 'secret', target: { user_id: 'alice' }, notification: { title: 'for alice' } });
    await engine.idle();
    await engine.registerDevice({ user_id: 'bob', platform: 'android', token: 'shared' }, null);
    const bob = await connect('bob', 'shared');
    expect(bob.ofType('NOTIFICATION')).toEqual([]);
    expect((await engine.stats()).bufferedFrames).toBe(0);
  });
});

describe('WebSocket sessions', () => {
  it('rejects missing parameters with 4400', async () => {
    makeEngine();
    const t = new FakeTransport();
    expect(await engine.acceptConnection(t, { userId: null, deviceId: 'd' }, null)).toBeNull();
    expect(t.closed).toEqual({ code: 4400, reason: 'BAD_REQUEST' });
  });

  it('rejects an identity mismatch with 4403', async () => {
    makeEngine();
    await storage.saveDevice(device());
    const t = await connect('usr_1', 'dev_1', { userId: 'someone-else' });
    expect(t.closed).toEqual({ code: 4403, reason: 'FORBIDDEN' });
  });

  it('rejects a device that is not registered to the user with 4404', async () => {
    makeEngine();
    await storage.saveDevice(device({ userId: 'other', token: 'dev_1' }));
    const t = await connect('usr_1', 'dev_1');
    expect(t.closed).toEqual({ code: 4404, reason: 'DEVICE_NOT_REGISTERED' });
  });

  it('sends READY with the heartbeat interval and answers PING with PONG', async () => {
    makeEngine({ heartbeatIntervalMs: 12_345 });
    await storage.saveDevice(device());
    const t = await connect('usr_1', 'dev_1');
    expect(t.sent[0]).toEqual({ type: 'READY', device_id: 'dev_1', heartbeat_interval_ms: 12_345, server_time: clock });
    t.receive({ type: 'PING' });
    expect(t.sent.at(-1)).toEqual({ type: 'PONG' });
    expect(engine.isConnected('dev_1')).toBe(true);
  });

  it('answers invalid frames with ERROR and keeps the connection open', async () => {
    makeEngine();
    await storage.saveDevice(device());
    const t = await connect('usr_1', 'dev_1');
    t.receive('not json');
    t.receive({ type: 'ACK' });
    t.receive({ type: 'WHAT' });
    expect(t.ofType('ERROR').map((f) => f.code)).toEqual(['INVALID_FRAME', 'INVALID_FRAME', 'INVALID_FRAME']);
    expect(t.closed).toBeNull();
  });

  it('closes silent connections with 4408 and every frame resets the timer', async () => {
    vi.useFakeTimers();
    makeEngine({ heartbeatTimeoutMs: 60_000 });
    await storage.saveDevice(device());
    const t = await connect('usr_1', 'dev_1');
    await vi.advanceTimersByTimeAsync(50_000);
    t.receive({ type: 'PING' });
    await vi.advanceTimersByTimeAsync(50_000);
    expect(t.closed).toBeNull();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(t.closed).toEqual({ code: 4408, reason: 'HEARTBEAT_TIMEOUT' });
    expect(engine.isConnected('dev_1')).toBe(false);
  });
});

describe('fan-out and store-and-forward', () => {
  it('delivers over the WebSocket and keeps the frame until ACK', async () => {
    makeEngine();
    await storage.saveDevice(device());
    const t = await connect('usr_1', 'dev_1');
    await engine.dispatch(note('e1', { data: { invoice: 'INV-1' } }));
    await engine.idle();
    const [frame] = t.ofType('NOTIFICATION');
    expect(frame).toMatchObject({ event_id: 'e1', collapsed_count: 1, data: { invoice: 'INV-1' }, timestamp: clock });
    expect(frame!.message_id).toMatch(/^msg_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect((await engine.stats()).bufferedFrames).toBe(1);
    t.receive({ type: 'ACK', message_id: frame!.message_id });
    await engine.idle();
    expect((await engine.stats()).bufferedFrames).toBe(0);
  });

  it('redelivers an unacknowledged frame after reconnect', async () => {
    makeEngine();
    await storage.saveDevice(device());
    const first = await connect('usr_1', 'dev_1');
    await engine.dispatch(note('e1'));
    await engine.idle();
    first.drop();
    const second = await connect('usr_1', 'dev_1');
    expect(second.ofType('NOTIFICATION').map((f) => f.event_id)).toEqual(['e1']);
  });

  it('flushes buffered frames in FIFO order right after READY', async () => {
    makeEngine();
    await storage.saveDevice(device());
    for (const id of ['e1', 'e2', 'e3']) {
      await engine.dispatch(note(id));
      await engine.idle();
      clock += 1;
    }
    const t = await connect('usr_1', 'dev_1');
    expect(t.sent.map((f) => f.type)).toEqual(['READY', 'NOTIFICATION', 'NOTIFICATION', 'NOTIFICATION']);
    expect(t.ofType('NOTIFICATION').map((f) => f.event_id)).toEqual(['e1', 'e2', 'e3']);
  });

  it('drops expired frames', async () => {
    makeEngine();
    await storage.saveDevice(device());
    await engine.dispatch(note('short', { options: { ttl_seconds: 10 } }));
    await engine.dispatch(note('long', { options: { ttl_seconds: 100 } }));
    await engine.idle();
    clock += 10_000;
    const t = await connect('usr_1', 'dev_1');
    expect(t.ofType('NOTIFICATION').map((f) => f.event_id)).toEqual(['long']);
  });

  it('does not buffer ttl 0 messages for offline devices', async () => {
    makeEngine();
    await storage.saveDevice(device());
    await engine.dispatch(note('now-or-never', { options: { ttl_seconds: 0 } }));
    await engine.idle();
    expect((await engine.stats()).bufferedFrames).toBe(0);
  });

  it('caps the buffer per device, evicting the oldest', async () => {
    makeEngine({ maxBufferedPerDevice: 2 });
    await storage.saveDevice(device());
    for (const id of ['a', 'b', 'c']) await engine.dispatch(note(id));
    await engine.idle();
    const t = await connect('usr_1', 'dev_1');
    expect(t.ofType('NOTIFICATION').map((f) => f.event_id)).toEqual(['b', 'c']);
  });

  it('fans out to every device of a tenant and to every tab of a device', async () => {
    makeEngine();
    await storage.saveDevice(device({ userId: 'u1', token: 'd1', tenantId: 'comp_99' }));
    await storage.saveDevice(device({ userId: 'u2', token: 'd2', tenantId: 'comp_99' }));
    await storage.saveDevice(device({ userId: 'u3', token: 'd3', tenantId: 'comp_42' }));
    const tab1 = await connect('u1', 'd1');
    const tab2 = await connect('u1', 'd1');
    const other = await connect('u2', 'd2');
    const outsider = await connect('u3', 'd3');
    await engine.dispatch({ id: 'e', target: { tenant_id: 'comp_99' }, notification: { title: 'hi' } });
    await engine.idle();
    expect(tab1.ofType('NOTIFICATION')).toHaveLength(1);
    expect(tab2.ofType('NOTIFICATION')).toHaveLength(1);
    expect(other.ofType('NOTIFICATION')).toHaveLength(1);
    expect(outsider.ofType('NOTIFICATION')).toHaveLength(0);
    // One dispatch shares one message id across devices.
    expect(tab1.ofType('NOTIFICATION')[0]!.message_id).toBe(other.ofType('NOTIFICATION')[0]!.message_id);
  });

  it('intersects tenant and topic targets', async () => {
    makeEngine();
    await storage.saveDevice(device({ userId: 'u1', token: 'd1', tenantId: 'comp_99', topics: ['payments'] }));
    await storage.saveDevice(device({ userId: 'u2', token: 'd2', tenantId: 'comp_99', topics: [] }));
    await storage.saveDevice(device({ userId: 'u3', token: 'd3', tenantId: 'comp_42', topics: ['payments'] }));
    const audience = await engine.resolveAudience({ user_id: null, tenant_id: 'comp_99', topic: 'payments' });
    expect(audience.map((d) => d.token)).toEqual(['d1']);
    const topicOnly = await engine.resolveAudience({ user_id: null, tenant_id: null, topic: 'payments' });
    expect(topicOnly.map((d) => d.token).sort()).toEqual(['d1', 'd3']);
  });

  it('treats a repeated (api key, event id) as a duplicate', async () => {
    makeEngine();
    await storage.saveDevice(device());
    const t = await connect('usr_1', 'dev_1');
    expect(await engine.dispatch(note('same'), 'key_a')).toEqual({ status: 'accepted', event_id: 'same' });
    expect(await engine.dispatch(note('same'), 'key_a')).toEqual({ status: 'duplicate', event_id: 'same' });
    expect(await engine.dispatch(note('same'), 'key_b')).toEqual({ status: 'accepted', event_id: 'same' });
    await engine.idle();
    expect(t.ofType('NOTIFICATION')).toHaveLength(2);
  });

  it('forgets event ids after the idempotency window', async () => {
    makeEngine({ idempotencyWindowMs: 1000 });
    await engine.dispatch(note('x'));
    clock += 1000;
    expect((await engine.dispatch(note('x'))).status).toBe('accepted');
  });

  it('send() accepts flat producer-style input', async () => {
    makeEngine();
    await storage.saveDevice(device());
    const t = await connect('usr_1', 'dev_1');
    const result = await engine.send({ userId: 'usr_1', title: 'Hi', body: 'there', clickAction: '/x' });
    expect(result.status).toBe('accepted');
    expect(result.event_id).toMatch(/^evt_/);
    await engine.idle();
    expect(t.ofType('NOTIFICATION')[0]?.notification).toEqual({ title: 'Hi', body: 'there', icon: null, click_action: '/x' });
  });

  it('emits observable events', async () => {
    makeEngine();
    await storage.saveDevice(device());
    const seen: string[] = [];
    for (const name of ['accepted', 'delivered', 'acked', 'connected', 'disconnected'] as const) {
      engine.on(name, () => seen.push(name));
    }
    const t = await connect('usr_1', 'dev_1');
    await engine.dispatch(note('e1'));
    await engine.idle();
    t.receive({ type: 'ACK', message_id: t.ofType('NOTIFICATION')[0]!.message_id });
    await engine.idle();
    t.drop();
    expect(seen).toEqual(['connected', 'accepted', 'delivered', 'acked', 'disconnected']);
  });

  it('reports storage failures as error events instead of throwing', async () => {
    makeEngine();
    const errors: string[] = [];
    engine.on('error', (e) => errors.push(e.context));
    storage.getDevicesByUserId = () => Promise.reject(new Error('db down'));
    await engine.dispatch(note('e1'));
    await engine.idle();
    expect(errors).toEqual(['storage lookup failed for event e1']);
  });
});

describe('push drivers', () => {
  async function setup(result: DriverResult | Error): Promise<FakeDriver> {
    const driver = new FakeDriver('ios');
    driver.result = result;
    makeEngine({ drivers: [driver] });
    await storage.saveDevice(device({ platform: 'ios', token: 'apns_tok' }));
    await engine.dispatch(note('e1', { options: { priority: 'high', collapse_key: 'k', collapse_window_ms: 0, ttl_seconds: 120 } }));
    await engine.idle();
    return driver;
  }

  it('passes the push context and drops the buffered frame on delivered', async () => {
    const driver = await setup({ status: 'delivered' });
    expect(driver.calls[0]?.context).toEqual({ ttlSeconds: 120, priority: 'high', collapseKey: 'k' });
    expect((await engine.stats()).bufferedFrames).toBe(0);
  });

  it('keeps the frame buffered after a wake-up', async () => {
    await setup({ status: 'wakeup' });
    const t = await connect('usr_1', 'apns_tok');
    expect(t.ofType('NOTIFICATION').map((f) => f.event_id)).toEqual(['e1']);
  });

  it('removes the device when the driver reports gone', async () => {
    const pruned: string[] = [];
    const driver = new FakeDriver('ios');
    driver.result = { status: 'gone', reason: 'Unregistered' };
    makeEngine({ drivers: [driver] });
    engine.on('pruned', (p) => pruned.push(`${p.token}:${p.reason}`));
    await storage.saveDevice(device({ platform: 'ios', token: 'apns_tok' }));
    await engine.dispatch(note('e1'));
    await engine.idle();
    expect(pruned).toEqual(['apns_tok:Unregistered']);
    expect(storage.size).toBe(0);
    expect((await engine.stats()).bufferedFrames).toBe(0);
  });

  it('keeps the frame buffered when the driver fails or throws', async () => {
    await setup({ status: 'failed', reason: 'HTTP 500' });
    expect((await engine.stats()).bufferedFrames).toBe(1);
    await engine.close();
    await setup(new Error('boom'));
    expect((await engine.stats()).bufferedFrames).toBe(1);
  });

  it('does not use push while the device has a live socket', async () => {
    const driver = new FakeDriver('ios');
    makeEngine({ drivers: [driver] });
    await storage.saveDevice(device({ platform: 'ios', token: 'apns_tok' }));
    const t = await connect('usr_1', 'apns_tok');
    await engine.dispatch(note('e1'));
    await engine.idle();
    expect(driver.calls).toHaveLength(0);
    expect(t.ofType('NOTIFICATION')).toHaveLength(1);
  });
});

describe('collapse and lifecycle', () => {
  it('uses a custom collapse formatter', async () => {
    vi.useFakeTimers();
    makeEngine({
      now: Date.now,
      collapseFormatter: (events, count) => ({
        notification: { title: `${count} invoices synced`, body: events.map((e) => e.id).join(','), icon: null, click_action: null },
        data: { ids: events.map((e) => e.id) },
      }),
    });
    await storage.saveDevice(device());
    const t = await connect('usr_1', 'dev_1');
    for (const id of ['a', 'b', 'c']) {
      await engine.dispatch(note(id, { options: { collapse_key: 'sync', collapse_window_ms: 1000 } }));
    }
    await vi.advanceTimersByTimeAsync(1000);
    await engine.idle();
    const [frame] = t.ofType('NOTIFICATION');
    expect(frame?.notification).toEqual({ title: '3 invoices synced', body: 'a,b,c', icon: null, click_action: null });
    expect(frame?.data).toEqual({ ids: ['a', 'b', 'c'] });
    expect(frame?.collapsed_count).toBe(3);
  });

  it('close() flushes open collapse windows, closes sockets with 1001 and refuses new work', async () => {
    makeEngine();
    await storage.saveDevice(device());
    const t = await connect('usr_1', 'dev_1');
    await engine.dispatch(note('held', { options: { collapse_key: 'k', collapse_window_ms: 60_000 } }));
    expect((await engine.stats()).pendingCollapseBuckets).toBe(1);
    await engine.close();
    expect(t.ofType('NOTIFICATION').map((f) => f.event_id)).toEqual(['held']);
    expect(t.closed).toEqual({ code: 1001, reason: 'GOING_AWAY' });
    await expect(engine.dispatch(note('late'))).rejects.toMatchObject({ status: 503, code: 'SHUTTING_DOWN' });
    const late = new FakeTransport();
    await engine.acceptConnection(late, { userId: 'usr_1', deviceId: 'dev_1' }, null);
    expect(late.closed?.code).toBe(1001);
  });

  it('requires a storage adapter', () => {
    expect(() => new TingPingEngine({} as TingPingEngineOptions)).toThrow(TypeError);
  });

  it('does not resolve inherited object keys as producer secrets', async () => {
    makeEngine({ producerSecrets: { real: 's' } });
    const body = Buffer.from('{}');
    for (const apiKey of ['constructor', '__proto__', 'toString']) {
      await expect(
        engine.handleDispatchRequest({ 'x-api-key': apiKey, 'x-timestamp': String(clock), 'x-signature': '0'.repeat(64) }, body),
      ).rejects.toMatchObject({ code: 'UNKNOWN_API_KEY' });
    }
  });

  it('supports an async secret resolver', async () => {
    makeEngine({ producerSecrets: async (key) => (key === 'dyn' ? 'dyn-secret' : undefined) });
    const { computeSignature } = await import('../src/index.js');
    const raw = JSON.stringify(note('e1'));
    const ts = String(clock);
    const result = await engine.handleDispatchRequest(
      { 'x-api-key': 'dyn', 'x-timestamp': ts, 'x-signature': computeSignature('dyn-secret', ts, raw) },
      Buffer.from(raw),
    );
    expect(result.status).toBe('accepted');
  });
});
