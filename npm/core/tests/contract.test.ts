import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BurstCollapser,
  buildApnsRequest,
  isApnsDeviceToken,
  buildDispatchBody,
  buildNotificationFrame,
  computeSignature,
  encodeUlid,
  fitPayload,
  InMemoryStorageAdapter,
  openPayload,
  parseClientFrame,
  sealPayload,
  TingPingEngine,
  attachTingPing,
  validateDispatch,
  validateRegister,
  validateUnregister,
  type DeviceRegistration,
  type NotificationFrame,
  type PushFrame,
} from '../src/index.js';
import { loadContract, scenarioDispatch, scenarioEvents, toSendInput } from '../../test-utils/contract.js';

describe('contract: HMAC vectors', () => {
  const vectors = loadContract<Array<Record<string, string>>>('hmac_vectors.json');
  it.each(vectors)('$name', (v) => {
    expect(computeSignature(v['secret']!, v['timestamp']!, v['body']!)).toBe(v['signature']);
    expect(computeSignature(v['secret']!, v['timestamp']!, Buffer.from(v['body']!, 'utf8'))).toBe(v['signature']);
  });
});

describe('contract: ULID vectors', () => {
  const vectors = loadContract<Array<{ time_ms: number; random_hex: string; ulid: string }>>('ulid_vectors.json');
  it.each(vectors)('$ulid', (v) => {
    expect(encodeUlid(v.time_ms, Buffer.from(v.random_hex, 'hex'))).toBe(v.ulid);
  });
});

describe('contract: encryption vectors', () => {
  const vectors = loadContract<Array<Record<string, string>>>('encryption_vectors.json');
  it.each(vectors)('$name', (v) => {
    const sealed = sealPayload(v['key']!, v['plaintext']!, Buffer.from(v['nonce_hex']!, 'hex'));
    expect(sealed).toBe(v['sealed']);
    expect(openPayload(v['key']!, v['sealed']!)).toBe(v['plaintext']);
  });
});

describe('contract: dispatch validation', () => {
  const { cases } = loadContract<{ cases: Array<{ name: string; valid: boolean; input: unknown; normalized?: unknown }> }>(
    'dispatch_validation.json',
  );
  it.each(cases)('$name', (c) => {
    if (c.valid) {
      expect(validateDispatch(c.input)).toEqual(c.normalized);
    } else {
      expect(() => validateDispatch(c.input)).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR', status: 400 }));
    }
  });
});

describe('contract: register / unregister validation', () => {
  const fixture = loadContract<{
    register: Array<{ name: string; valid: boolean; input: unknown; normalized?: unknown }>;
    unregister: Array<{ name: string; valid: boolean; input: unknown; normalized?: unknown }>;
  }>('register_validation.json');
  it.each(fixture.register)('register: $name', (c) => {
    if (c.valid) expect(validateRegister(c.input)).toEqual(c.normalized);
    else expect(() => validateRegister(c.input)).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  });
  it.each(fixture.unregister)('unregister: $name', (c) => {
    if (c.valid) expect(validateUnregister(c.input)).toEqual(c.normalized);
    else expect(() => validateUnregister(c.input)).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  });
});

describe('contract: frames', () => {
  const fixture = loadContract<any>('frames.json');
  it.each(fixture.notification_frames as any[])('build: $name', (c) => {
    const frame = buildNotificationFrame(validateDispatch(c.dispatch), c.message_id, c.timestamp, c.collapsed_count);
    expect(frame).toEqual(c.frame);
    expect(Object.keys(frame)).toEqual(Object.keys(c.frame));
  });
  it.each(fixture.client_frames as any[])('parse: $name', (c) => {
    const result = parseClientFrame(c.raw);
    expect(result.ok).toBe(c.valid);
    if (result.ok) expect(result.frame).toEqual(c.frame);
  });
});

describe('contract: producer send() → dispatch body', () => {
  const { cases } = loadContract<{ cases: Array<{ name: string; input: Record<string, unknown>; body?: unknown; error?: boolean }> }>(
    'producer_cases.json',
  );
  it.each(cases)('$name', (c) => {
    const input = toSendInput(c.input);
    if (c.error === true) {
      expect(() => buildDispatchBody(input, () => 'evt_generated')).toThrow();
    } else {
      expect(buildDispatchBody(input, () => 'evt_generated')).toEqual(c.body);
      // Every producer body must also pass server-side validation.
      expect(() => validateDispatch(c.body)).not.toThrow();
    }
  });
});

describe('contract: push payload fitting', () => {
  const fixture = loadContract<any>('push_truncation.json');
  const apnsAlert = (f: PushFrame): string => {
    const aps: Record<string, unknown> = {
      alert: { title: f.notification?.title ?? '', body: f.notification?.body ?? '' },
      sound: 'default',
    };
    if (f.collapse_key !== null) aps['thread-id'] = f.collapse_key;
    return JSON.stringify({ aps, tp: f });
  };
  it.each(fixture.cases as any[])('$name', (c) => {
    const frame = fixture.frames[c.frame] as NotificationFrame;
    const encode = c.encoding === 'webpush' ? (f: PushFrame) => JSON.stringify(f) : apnsAlert;
    const fitted = fitPayload(frame, encode, c.limit_bytes);
    expect(fitted.level).toBe(c.level);
    expect(Buffer.byteLength(fitted.payload, 'utf8')).toBeLessThanOrEqual(c.limit_bytes);
    const expected = c.level === 0 ? frame : fixture.expected_frames[c.frame][String(c.level)];
    expect(fitted.frame).toEqual(expected);
  });
});

describe('contract: APNs requests', () => {
  const fixture = loadContract<any>('apns_requests.json');
  it.each(fixture.cases as any[])('$name', (c) => {
    const frame = fixture[c.frame] as NotificationFrame;
    const device: DeviceRegistration = {
      userId: 'u',
      tenantId: null,
      platform: 'ios',
      token: c.device.token,
      subscription: null,
      topics: [],
      deviceMeta: {},
      encryptionKey: c.device.encryption_key,
      updatedAt: 0,
    };
    const request = buildApnsRequest(
      device,
      frame,
      { ttlSeconds: c.context.ttl_seconds, priority: c.context.priority, collapseKey: c.context.collapse_key },
      {
        bundleId: c.config.bundle_id,
        mode: c.config.mode,
        ...(c.config.encrypted_alert === null ? {} : { encryptedAlert: c.config.encrypted_alert }),
      },
    );
    const headers = { ...c.headers };
    if (headers['apns-collapse-id'] === '$sha256_of_collapse_key') {
      headers['apns-collapse-id'] = createHash('sha256').update(c.context.collapse_key).digest('hex');
    }
    expect(request.path).toBe(c.path);
    expect(request.headers).toEqual(headers);
    expect(request.onSuccess).toBe(c.on_success);
    expect(JSON.parse(request.body)).toEqual(request.payload);
    if (c.payload !== undefined) expect(request.payload).toEqual(c.payload);
    if (c.payload_keys !== undefined) {
      expect(Object.keys(request.payload).sort()).toEqual([...c.payload_keys].sort());
      expect(request.payload['aps']).toEqual(c.payload_aps);
      const opened = JSON.parse(openPayload(c.device.encryption_key, request.payload['tp_enc'] as string));
      expect(opened).toEqual(frame);
    }
  });
});

describe('contract: APNs token support', () => {
  const fixture = loadContract<any>('apns_requests.json');
  it.each(fixture.token_support as any[])('$name', (c) => {
    expect(isApnsDeviceToken(c.token)).toBe(c.supported);
  });
});

describe('contract: HTTP dispatch authentication ordering', () => {
  const fixture = loadContract<any>('http_dispatch_cases.json');
  let server: Server | undefined;
  let engine: TingPingEngine | undefined;

  afterEach(async () => {
    await engine?.close();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    engine = undefined;
  });

  it.each(fixture.cases as any[])('$name', async (c) => {
    const now = fixture.server_now_ms as number;
    engine = new TingPingEngine({
      storage: new InMemoryStorageAdapter(),
      producerSecrets: fixture.secrets,
      now: () => now,
    });
    server = createServer();
    attachTingPing({ httpServer: server, engine });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;

    const body: string = c.body === '$valid_body' ? fixture.valid_body : c.body;
    const timestamp: string | null =
      'timestamp_offset_ms' in c ? String(now + c.timestamp_offset_ms) : (c.timestamp ?? null);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (c.api_key !== null) headers['x-api-key'] = c.api_key;
    if (timestamp !== null) headers['x-timestamp'] = timestamp;
    const secret = fixture.secrets['tp_test_key'] as string;
    if (c.signature === 'valid') headers['x-signature'] = computeSignature(secret, timestamp ?? '', body);
    else if (c.signature === 'uppercase') headers['x-signature'] = computeSignature(secret, timestamp ?? '', body).toUpperCase();
    else if (c.signature === 'wrong_secret') headers['x-signature'] = computeSignature('not-the-secret', timestamp ?? '', body);
    else if (c.signature !== null) headers['x-signature'] = c.signature.literal;

    const response = await fetch(`http://127.0.0.1:${port}/tingping/dispatch`, { method: 'POST', headers, body });
    const json = (await response.json()) as any;
    expect(response.status).toBe(c.status);
    if (c.code !== undefined) expect(json.error.code).toBe(c.code);
    if (c.response !== undefined) expect(json).toEqual(c.response);
  });
});

describe('contract: collapse scenarios', () => {
  const { scenarios } = loadContract<{ scenarios: any[] }>('collapse_scenarios.json');

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(scenarios)('$name', async (scenario) => {
    vi.useFakeTimers({ now: 0 });
    const delivered: Array<Record<string, unknown>> = [];
    const collapser = new BurstCollapser(({ dispatch, collapsedCount }) => {
      delivered.push({
        at_ms: Date.now(),
        event_id: dispatch.id,
        title: dispatch.notification?.title,
        collapsed_count: collapsedCount,
        priority: dispatch.options.priority,
        collapse_key: dispatch.options.collapse_key,
        target: dispatch.target,
      });
    });
    let clock = 0;
    for (const event of scenarioEvents(scenario.events)) {
      await vi.advanceTimersByTimeAsync(event.at_ms - clock);
      clock = event.at_ms;
      collapser.submit(validateDispatch(scenarioDispatch(event)));
    }
    await vi.advanceTimersByTimeAsync(70_000);
    expect(delivered).toEqual(scenario.deliveries);
    expect(collapser.pendingBuckets).toBe(0);
  });

  it('the engine routes a collapsed burst to devices as one frame', async () => {
    vi.useFakeTimers({ now: 0 });
    const storage = new InMemoryStorageAdapter();
    const engine = new TingPingEngine({ storage });
    await storage.saveDevice({
      userId: 'u1', tenantId: 'comp_99', platform: 'android', token: 'dev_1', subscription: null,
      topics: [], deviceMeta: {}, encryptionKey: null, updatedAt: 0,
    });
    const frames: NotificationFrame[] = [];
    await engine.acceptConnection(
      {
        send: (text) => {
          const frame = JSON.parse(text);
          if (frame.type === 'NOTIFICATION') frames.push(frame);
        },
        close: () => undefined,
        onMessage: () => undefined,
        onClose: () => undefined,
      },
      { userId: 'u1', deviceId: 'dev_1' },
      null,
    );
    const events = scenarioEvents(scenarios[0].events);
    for (const event of events) await engine.dispatch(scenarioDispatch(event));
    expect(frames).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3_000);
    await engine.idle();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ event_id: 'evt_50', collapsed_count: 50, collapse_key: 'comp_99_sync' });
    await engine.close();
  });
});
