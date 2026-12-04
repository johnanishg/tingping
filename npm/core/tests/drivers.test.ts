import { createECDH, generateKeyPairSync, randomBytes, verify, type KeyObject } from 'node:crypto';
import { createServer as createH2Server, type Http2Server, type IncomingHttpHeaders, type ServerHttp2Session } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { generateRequestDetails } from 'web-push';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApnsDriver,
  createApnsJwt,
  generateEncryptionKey,
  generateVapidKeys,
  InMemoryStorageAdapter,
  openPayload,
  TingPingEngine,
  WebPushDriver,
  type DeviceRegistration,
  type NotificationFrame,
  type WebPushSendOptions,
  type WebPushSubscription,
} from '../src/index.js';
import { device } from './helpers.js';

const require = createRequire(import.meta.url);
const ece = require('http_ece') as {
  decrypt(buffer: Buffer, params: { version: string; privateKey: unknown; authSecret: string }): Buffer;
};

const frame: NotificationFrame = {
  type: 'NOTIFICATION',
  message_id: 'msg_1',
  event_id: 'evt_1',
  collapse_key: null,
  collapsed_count: 1,
  notification: { title: 'Payment Received', body: '₹45,000', icon: null, click_action: '/invoices/1' },
  data: { voucher_id: 'INV-2045' },
  timestamp: 1_735_689_600_000,
};

const context = { ttlSeconds: 3600, priority: 'high' as const, collapseKey: null };

function webDevice(subscription: WebPushSubscription | null = { endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } }): DeviceRegistration {
  return device({ platform: 'web', token: 'web_1', subscription });
}

describe('WebPushDriver', () => {
  const vapid = { subject: 'mailto:ops@example.com', ...generateVapidKeys() };

  it('only supports web devices that have a subscription', () => {
    const driver = new WebPushDriver({ vapid, sender: async () => undefined });
    expect(driver.supports(webDevice())).toBe(true);
    expect(driver.supports(webDevice(null))).toBe(false);
    expect(driver.supports(device({ platform: 'ios' }))).toBe(false);
  });

  it('requires complete VAPID credentials', () => {
    expect(() => new WebPushDriver({ vapid: { ...vapid, privateKey: '' } })).toThrow(TypeError);
  });

  it('sends the frame with TTL, urgency and timeout', async () => {
    const calls: Array<{ payload: string; options: WebPushSendOptions }> = [];
    const driver = new WebPushDriver({ vapid, timeoutMs: 1234, sender: async (_s, payload, options) => void calls.push({ payload, options }) });
    expect(await driver.send(webDevice(), frame, context)).toEqual({ status: 'delivered' });
    expect(JSON.parse(calls[0]!.payload)).toEqual(frame);
    expect(calls[0]!.options).toEqual({ vapidDetails: vapid, TTL: 3600, urgency: 'high', timeout: 1234 });
    await driver.send(webDevice(), frame, { ...context, priority: 'normal' });
    expect(calls[1]!.options.urgency).toBe('normal');
  });

  it('maps push service responses to driver results', async () => {
    const failWith = (statusCode?: number) =>
      new WebPushDriver({
        vapid,
        sender: async () => {
          throw Object.assign(new Error('push failed'), statusCode === undefined ? {} : { statusCode });
        },
      });
    expect(await failWith(410).send(webDevice(), frame, context)).toEqual({ status: 'gone', reason: 'push service responded 410' });
    expect((await failWith(404).send(webDevice(), frame, context)).status).toBe('gone');
    expect(await failWith(429).send(webDevice(), frame, context)).toMatchObject({ status: 'failed', reason: 'push service responded 429' });
    expect(await failWith().send(webDevice(), frame, context)).toMatchObject({ status: 'failed', reason: 'push request failed' });
    expect((await failWith(410).send(webDevice(null), frame, context)).status).toBe('failed');
  });

  it('truncates oversized payloads and reports a wake-up', async () => {
    let sent = '';
    const driver = new WebPushDriver({ vapid, sender: async (_s, payload) => void (sent = payload) });
    const big = { ...frame, data: { blob: 'x'.repeat(5000) } };
    expect(await driver.send(webDevice(), big, context)).toEqual({ status: 'wakeup' });
    expect(JSON.parse(sent)).toEqual({ ...frame, data: {}, truncated: true });
  });

  it('produces a payload a real browser subscription can decrypt (RFC 8291)', async () => {
    const receiver = createECDH('prime256v1');
    receiver.generateKeys();
    const auth = randomBytes(16);
    const subscription = {
      endpoint: 'https://updates.push.example.net/wpush/v2/abc',
      keys: { p256dh: receiver.getPublicKey('base64url'), auth: auth.toString('base64url') },
    };
    let details: ReturnType<typeof generateRequestDetails> | undefined;
    const driver = new WebPushDriver({
      vapid,
      sender: async (sub, payload, options) => {
        details = generateRequestDetails(sub, payload, options);
      },
    });
    await driver.send(webDevice(subscription), frame, context);
    expect(details?.endpoint).toBe(subscription.endpoint);
    expect(details?.headers['TTL']).toBe(3600);
    expect(details?.headers['Urgency']).toBe('high');
    expect(String(details?.headers['Authorization'])).toMatch(/^vapid t=.+, k=/);
    const plaintext = ece.decrypt(details!.body as Buffer, {
      version: 'aes128gcm',
      privateKey: receiver,
      authSecret: auth.toString('base64url'),
    });
    expect(JSON.parse(plaintext.toString('utf8'))).toEqual(frame);
  });

  it('is used by the engine for offline web devices', async () => {
    const payloads: string[] = [];
    const storage = new InMemoryStorageAdapter();
    const engine = new TingPingEngine({
      storage,
      drivers: [new WebPushDriver({ vapid, sender: async (_s, p) => void payloads.push(p) })],
    });
    await storage.saveDevice(webDevice());
    await engine.send({ userId: 'usr_1', title: 'Hello' });
    await engine.idle();
    expect(payloads).toHaveLength(1);
    expect((await engine.stats()).bufferedFrames).toBe(0);
    await engine.close();
  });
});

interface Recorded {
  headers: IncomingHttpHeaders;
  body: string;
}

describe('ApnsDriver (HTTP/2)', () => {
  let server: Http2Server;
  let endpoint: string;
  let recorded: Recorded[];
  let responses: Array<{ status: number; body?: string; hang?: boolean }>;
  let sessions: ServerHttp2Session[];
  let keys: { privateKey: KeyObject; publicKey: KeyObject };
  let pem: string;
  let clock: number;

  beforeEach(async () => {
    recorded = [];
    responses = [];
    sessions = [];
    clock = 1_735_689_600_000;
    keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    server = createH2Server();
    server.on('session', (s) => sessions.push(s));
    server.on('stream', (stream, headers) => {
      let body = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => (body += chunk));
      stream.on('end', () => {
        recorded.push({ headers, body });
        const response = responses.shift() ?? { status: 200 };
        if (response.hang === true) return;
        stream.respond({ ':status': response.status, 'apns-id': 'abc' });
        stream.end(response.body ?? '');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const s of sessions) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function makeDriver(overrides: Record<string, unknown> = {}): ApnsDriver {
    return new ApnsDriver(
      { teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey: pem, bundleId: 'com.example.portal', endpoint, ...overrides },
      () => clock,
    );
  }

  function verifyJwt(authorization: string | string[] | undefined): { header: any; claims: any; token: string } {
    const token = String(authorization).replace(/^bearer /, '');
    const [h, c, s] = token.split('.');
    const valid = verify('sha256', Buffer.from(`${h}.${c}`), { key: keys.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url'));
    expect(valid).toBe(true);
    return {
      header: JSON.parse(Buffer.from(h!, 'base64url').toString()),
      claims: JSON.parse(Buffer.from(c!, 'base64url').toString()),
      token,
    };
  }

  const iosDevice = (overrides: Partial<DeviceRegistration> = {}) => device({ platform: 'ios', token: '740f4707bebcf74f9b7c25d48e3358945f6aa01da5ddb387462c7eaf61bb78ad', ...overrides });

  it('posts an alert with a valid ES256 provider token', async () => {
    const driver = makeDriver();
    expect(driver.supports(iosDevice())).toBe(true);
    expect(driver.supports(device({ platform: 'android' }))).toBe(false);
    expect(driver.supports(iosDevice({ token: 'ios_generated-id' }))).toBe(false);
    expect(await driver.send(iosDevice(), frame, context)).toEqual({ status: 'delivered' });
    const [request] = recorded;
    expect(request!.headers[':method']).toBe('POST');
    expect(request!.headers[':path']).toBe('/3/device/740f4707bebcf74f9b7c25d48e3358945f6aa01da5ddb387462c7eaf61bb78ad');
    expect(request!.headers['apns-topic']).toBe('com.example.portal');
    expect(request!.headers['apns-push-type']).toBe('alert');
    expect(request!.headers['apns-priority']).toBe('10');
    expect(request!.headers['apns-expiration']).toBe(String(1_735_689_600 + 3600));
    const jwt = verifyJwt(request!.headers['authorization']);
    expect(jwt.header).toEqual({ alg: 'ES256', kid: 'KEY1234567' });
    expect(jwt.claims).toEqual({ iss: 'TEAM123456', iat: 1_735_689_600 });
    expect(JSON.parse(request!.body)).toEqual({
      aps: { alert: { title: 'Payment Received', body: '₹45,000' }, sound: 'default' },
      tp: frame,
    });
    await driver.close();
  });

  it('reuses the provider token and refreshes it after ExpiredProviderToken', async () => {
    const driver = makeDriver();
    responses = [{ status: 200 }, { status: 403, body: '{"reason":"ExpiredProviderToken"}' }, { status: 200 }];
    await driver.send(iosDevice(), frame, context);
    clock += 1000;
    expect((await driver.send(iosDevice(), frame, context)).status).toBe('failed');
    clock += 1000;
    await driver.send(iosDevice(), frame, context);
    const tokens = recorded.map((r) => verifyJwt(r.headers['authorization']).token);
    expect(tokens[0]).toBe(tokens[1]);
    expect(tokens[2]).not.toBe(tokens[1]);
    await driver.close();
  });

  it('refreshes the provider token after 50 minutes', async () => {
    const driver = makeDriver();
    await driver.send(iosDevice(), frame, context);
    clock += 51 * 60 * 1000;
    await driver.send(iosDevice(), frame, context);
    const iats = recorded.map((r) => verifyJwt(r.headers['authorization']).claims.iat);
    expect(iats[1] - iats[0]).toBe(51 * 60);
    await driver.close();
  });

  it('reports gone for Unregistered and BadDeviceToken, failed otherwise', async () => {
    const driver = makeDriver();
    responses = [
      { status: 410, body: '{"reason":"Unregistered"}' },
      { status: 400, body: '{"reason":"BadDeviceToken"}' },
      { status: 400, body: '{"reason":"PayloadTooLarge"}' },
      { status: 500, body: 'not json' },
    ];
    expect(await driver.send(iosDevice(), frame, context)).toEqual({ status: 'gone', reason: 'Unregistered' });
    expect(await driver.send(iosDevice(), frame, context)).toEqual({ status: 'gone', reason: 'BadDeviceToken' });
    expect(await driver.send(iosDevice(), frame, context)).toEqual({ status: 'failed', reason: 'APNs responded 400 (PayloadTooLarge)' });
    expect(await driver.send(iosDevice(), frame, context)).toEqual({ status: 'failed', reason: 'APNs responded 500' });
    await driver.close();
  });

  it('times out hung requests', async () => {
    const driver = makeDriver({ requestTimeoutMs: 150 });
    responses = [{ status: 200, hang: true }];
    expect(await driver.send(iosDevice(), frame, context)).toMatchObject({ status: 'failed', reason: 'APNs request failed' });
    await driver.close();
  });

  it('reconnects after the server closes the session', async () => {
    const driver = makeDriver();
    await driver.send(iosDevice(), frame, context);
    for (const s of sessions) s.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await driver.send(iosDevice(), frame, context)).toEqual({ status: 'delivered' });
    expect(sessions.length).toBe(2);
    await driver.close();
  });

  it('fails cleanly when APNs is unreachable', async () => {
    const driver = new ApnsDriver({ teamId: 'T', keyId: 'K', privateKey: pem, bundleId: 'b', endpoint: 'http://127.0.0.1:1' });
    expect((await driver.send(iosDevice(), frame, context)).status).toBe('failed');
    await driver.close();
  });

  it('seals the frame for devices with an encryption key', async () => {
    const key = generateEncryptionKey();
    const driver = makeDriver({ encryptedAlert: { title: 'Secure update' } });
    expect(await driver.send(iosDevice({ encryptionKey: key }), frame, context)).toEqual({ status: 'delivered' });
    const payload = JSON.parse(recorded[0]!.body);
    expect(payload.aps).toEqual({ alert: { title: 'Secure update', body: '' }, 'mutable-content': 1 });
    expect(JSON.parse(openPayload(key, payload.tp_enc))).toEqual(frame);
    expect(recorded[0]!.body).not.toContain('Payment Received');
    await driver.close();
  });

  it('sends background wake-ups in silent mode', async () => {
    const driver = makeDriver({ mode: 'silent' });
    expect(await driver.send(iosDevice(), frame, context)).toEqual({ status: 'wakeup' });
    expect(recorded[0]!.headers['apns-push-type']).toBe('background');
    expect(recorded[0]!.headers['apns-priority']).toBe('5');
    expect(JSON.parse(recorded[0]!.body)).toEqual({ aps: { 'content-available': 1 }, tp_wake: { message_id: 'msg_1' } });
    await driver.close();
  });

  it('validates its configuration', () => {
    expect(() => new ApnsDriver({ teamId: '', keyId: 'K', privateKey: pem, bundleId: 'b' })).toThrow('apns.teamId is required');
  });

  it('createApnsJwt accepts a PEM string', () => {
    const token = createApnsJwt('TEAM', 'KID', pem, 42);
    expect(verifyJwt(`bearer ${token}`).claims).toEqual({ iss: 'TEAM', iat: 42 });
  });
});
