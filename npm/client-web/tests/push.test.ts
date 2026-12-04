import { afterEach, describe, expect, it } from 'vitest';
import {
  currentPushPermission,
  fetchVapidPublicKey,
  isPushSupported,
  subscribeToPush,
  unsubscribeFromPush,
  urlBase64ToUint8Array,
} from '../src/push.js';
import { recordingFetch } from './helpers.js';
import { fakeSubscription, FakeWorker, installPushEnv, VAPID_KEY, type PushEnv } from './push-env.js';

let env: PushEnv | undefined;
afterEach(() => {
  env?.uninstall();
  env = undefined;
});

describe('urlBase64ToUint8Array', () => {
  it('decodes URL-safe base64 with or without padding', () => {
    const bytes = Uint8Array.from([251, 255, 191, 0, 1, 2, 3]);
    const urlSafe = Buffer.from(bytes).toString('base64url');
    expect(urlSafe).toMatch(/[-_]/);
    expect(Array.from(urlBase64ToUint8Array(urlSafe))).toEqual(Array.from(bytes));
    expect(Array.from(urlBase64ToUint8Array(Buffer.from(bytes).toString('base64')))).toEqual(Array.from(bytes));
  });

  it('decodes a 65-byte VAPID key', () => {
    const key = urlBase64ToUint8Array(VAPID_KEY);
    expect(key.length).toBe(65);
    expect(key[0]).toBe(4);
    expect(key.buffer).toBeInstanceOf(ArrayBuffer);
  });
});

describe('fetchVapidPublicKey', () => {
  it('reads public_key from /vapid-public-key', async () => {
    const { fetch, requests } = recordingFetch({
      '/vapid-public-key': () => Response.json({ public_key: VAPID_KEY }),
    });
    await expect(fetchVapidPublicKey('https://api.example.com/tingping/', fetch)).resolves.toBe(VAPID_KEY);
    expect(requests[0]?.url).toBe('https://api.example.com/tingping/vapid-public-key');
  });

  it('returns null when the server has no Web Push configured', async () => {
    const { fetch } = recordingFetch({
      '/vapid-public-key': () => Response.json({ error: { code: 'NOT_FOUND', message: 'x' } }, { status: 404 }),
    });
    await expect(fetchVapidPublicKey('https://api.example.com', fetch)).resolves.toBeNull();
  });

  it('throws on other errors', async () => {
    const { fetch } = recordingFetch({ '/vapid-public-key': () => new Response('down', { status: 503 }) });
    await expect(fetchVapidPublicKey('https://api.example.com', fetch)).rejects.toThrow(/HTTP 503/);
  });
});

describe('support detection', () => {
  it('is unsupported in a plain jsdom window', () => {
    expect(isPushSupported()).toBe(false);
    expect(currentPushPermission()).toBe('unsupported');
  });

  it('reports the Notification permission when supported', () => {
    env = installPushEnv({ permission: 'denied' });
    expect(isPushSupported()).toBe(true);
    expect(currentPushPermission()).toBe('denied');
  });
});

describe('subscribeToPush', () => {
  it('returns null when unsupported', async () => {
    await expect(subscribeToPush({ vapidPublicKey: VAPID_KEY })).resolves.toBeNull();
  });

  it('does not prompt unless asked', async () => {
    env = installPushEnv({ permission: 'default' });
    await expect(subscribeToPush({ vapidPublicKey: VAPID_KEY })).resolves.toBeNull();
    expect(env.notification.requestPermission).not.toHaveBeenCalled();
    expect(env.container.register).not.toHaveBeenCalled();
  });

  it('returns null when the user denies', async () => {
    env = installPushEnv({ permission: 'default', grant: 'denied' });
    await expect(subscribeToPush({ vapidPublicKey: VAPID_KEY, requestPermission: true })).resolves.toBeNull();
    expect(env.notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(env.pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('prompts, registers the worker and subscribes with the VAPID key', async () => {
    env = installPushEnv({ permission: 'default', grant: 'granted' });
    const sub = await subscribeToPush({
      vapidPublicKey: VAPID_KEY,
      requestPermission: true,
      serviceWorkerUrl: '/tingping-sw.js',
      serviceWorkerScope: '/app/',
    });
    expect(env.container.register).toHaveBeenCalledWith('/tingping-sw.js', { scope: '/app/' });
    const call = env.pushManager.subscribe.mock.calls[0]?.[0];
    expect(call?.userVisibleOnly).toBe(true);
    expect(Array.from(call?.applicationServerKey ?? [])).toEqual(Array.from(urlBase64ToUint8Array(VAPID_KEY)));
    expect(sub).toEqual({
      endpoint: 'https://push.example.net/sub/1',
      keys: { p256dh: 'p256dh-https://push.example.net/sub/1', auth: 'auth-https://push.example.net/sub/1' },
    });
  });

  it('defaults to /sw.js with no explicit scope', async () => {
    env = installPushEnv({ permission: 'granted' });
    await subscribeToPush({ vapidPublicKey: VAPID_KEY });
    expect(env.container.register).toHaveBeenCalledWith('/sw.js', undefined);
  });

  it('reuses an existing subscription for the same key', async () => {
    const existing = fakeSubscription('https://push.example.net/existing', urlBase64ToUint8Array(VAPID_KEY));
    env = installPushEnv({ permission: 'granted', existing });
    const sub = await subscribeToPush({ vapidPublicKey: VAPID_KEY });
    expect(sub?.endpoint).toBe('https://push.example.net/existing');
    expect(env.pushManager.subscribe).not.toHaveBeenCalled();
    expect(existing.unsubscribe).not.toHaveBeenCalled();
  });

  it('replaces a subscription made for a different key', async () => {
    const existing = fakeSubscription('https://push.example.net/old', Uint8Array.from([4, 1, 2, 3]));
    env = installPushEnv({ permission: 'granted', existing });
    const sub = await subscribeToPush({ vapidPublicKey: VAPID_KEY });
    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
    expect(sub?.endpoint).toBe('https://push.example.net/sub/1');
  });

  it('replaces a subscription that has no key recorded', async () => {
    const existing = fakeSubscription('https://push.example.net/legacy', null);
    env = installPushEnv({ permission: 'granted', existing });
    const sub = await subscribeToPush({ vapidPublicKey: VAPID_KEY });
    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
    expect(sub?.endpoint).toBe('https://push.example.net/sub/1');
  });

  it('waits for a freshly installed worker to activate', async () => {
    const worker = new FakeWorker('installing');
    env = installPushEnv({ permission: 'granted', installing: worker });
    let settled = false;
    const pending = subscribeToPush({ vapidPublicKey: VAPID_KEY }).then((s) => {
      settled = true;
      return s;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    expect(env.pushManager.subscribe).not.toHaveBeenCalled();
    worker.transition('installed');
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    worker.transition('activated');
    await expect(pending).resolves.not.toBeNull();
  });

  it('fails when the worker becomes redundant', async () => {
    const worker = new FakeWorker('installing');
    env = installPushEnv({ permission: 'granted', installing: worker });
    const pending = subscribeToPush({ vapidPublicKey: VAPID_KEY });
    await new Promise((r) => setTimeout(r, 0));
    worker.transition('redundant');
    await expect(pending).rejects.toThrow(/failed to install/);
  });

  it('rejects an incomplete subscription from the browser', async () => {
    env = installPushEnv({ permission: 'granted' });
    env.pushManager.subscribe.mockResolvedValueOnce({
      ...fakeSubscription('https://push.example.net/bad', urlBase64ToUint8Array(VAPID_KEY)),
      toJSON: () => ({ endpoint: 'https://push.example.net/bad', keys: {} }),
    });
    await expect(subscribeToPush({ vapidPublicKey: VAPID_KEY })).rejects.toThrow(/incomplete/);
  });
});

describe('unsubscribeFromPush', () => {
  it('is a no-op when unsupported', async () => {
    await expect(unsubscribeFromPush()).resolves.toBe(false);
  });

  it('unsubscribes the current subscription', async () => {
    env = installPushEnv({ permission: 'granted' });
    await subscribeToPush({ vapidPublicKey: VAPID_KEY });
    expect(env.current).not.toBeNull();
    await expect(unsubscribeFromPush('/sw.js')).resolves.toBe(true);
    expect(env.container.getRegistration).toHaveBeenCalledWith('/sw.js');
    expect(env.current).toBeNull();
    await expect(unsubscribeFromPush()).resolves.toBe(false);
  });
});
