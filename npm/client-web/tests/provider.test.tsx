import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationFrame } from '@tingping/client-core';
import { DEVICE_ID_STORAGE_KEY } from '../src/device-id.js';
import { TingPingProvider, useTingPing, type TingPingContextValue, type TingPingProviderProps } from '../src/provider.js';
import { SW_MESSAGE } from '../src/sw-handlers.js';
import { FakeSocket, frame, recordingFetch } from './helpers.js';
import { installPushEnv, VAPID_KEY, type PushEnv } from './push-env.js';

let ctx: TingPingContextValue | undefined;
function Probe(): null {
  ctx = useTingPing();
  return null;
}

function current(): TingPingContextValue {
  if (ctx === undefined) throw new Error('provider did not render');
  return ctx;
}

const SERVER = 'https://api.example.com/tingping';

function setup(overrides: Partial<TingPingProviderProps> = {}, routes?: Parameters<typeof recordingFetch>[0]) {
  const http = recordingFetch(routes);
  const props: TingPingProviderProps = {
    serverUrl: SERVER,
    userId: 'u1',
    authToken: 'tok-1',
    clientOptions: { createWebSocket: (url) => new FakeSocket(url), fetch: http.fetch, random: () => 0.5 },
    ...overrides,
  };
  const view = render(
    <TingPingProvider {...props}>
      <Probe />
    </TingPingProvider>,
  );
  const rerender = (next: Partial<TingPingProviderProps>) =>
    view.rerender(
      <TingPingProvider {...props} {...next}>
        <Probe />
      </TingPingProvider>,
    );
  return { ...view, http, props, rerender };
}

async function connected(): Promise<FakeSocket> {
  await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
  const socket = FakeSocket.last;
  act(() => socket.serverReady());
  expect(current().status).toBe('open');
  return socket;
}

let env: PushEnv | undefined;

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
  ctx = undefined;
});

afterEach(() => {
  cleanup();
  env?.uninstall();
  env = undefined;
});

describe('TingPingProvider', () => {
  it('registers this browser, then connects and reports status', async () => {
    const { http } = setup({ topics: ['news'], deviceMeta: { app: 'demo' }, tenantId: 't1' });
    const socket = await connected();
    const deviceId = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    expect(deviceId).toMatch(/^web_/);
    expect(current().deviceId).toBe(deviceId);
    expect(current().isConnected).toBe(true);
    expect(current().pushPermission).toBe('unsupported');
    expect(current().pushEnabled).toBe(false);

    const register = http.requests.find((r) => r.url.endsWith('/devices/register'));
    expect(register?.headers['authorization']).toBe('Bearer tok-1');
    expect(register?.body).toEqual({
      user_id: 'u1',
      tenant_id: 't1',
      platform: 'web',
      token: deviceId,
      subscription: null,
      topics: ['news'],
      device_meta: { app: 'demo' },
      encryption_key: null,
    });
    const url = new URL(socket.url);
    expect(url.origin + url.pathname).toBe('wss://api.example.com/tingping/ws');
    expect(url.searchParams.get('device_id')).toBe(deviceId);
    expect(url.searchParams.get('access_token')).toBe('tok-1');
  });

  it('collects notifications, ACKs them and calls onNotification', async () => {
    const onNotification = vi.fn();
    setup({ onNotification, maxNotifications: 2 });
    const socket = await connected();
    const frames = ['A', 'B', 'C'].map((s) => frame({ message_id: `msg_${s}`, event_id: `evt_${s}` }));
    for (const f of frames) act(() => socket.serverSend(f));
    act(() => socket.serverSend(frames[2])); // duplicate: ACKed again, not re-delivered

    expect(onNotification.mock.calls.map((c) => (c[0] as NotificationFrame).message_id)).toEqual(['msg_A', 'msg_B', 'msg_C']);
    expect(current().notifications.map((f) => f.message_id)).toEqual(['msg_C', 'msg_B']);
    expect(current().lastNotification?.message_id).toBe('msg_C');
    expect(socket.sent.filter((f) => f.type === 'ACK').map((f) => f['message_id'])).toEqual([
      'msg_A',
      'msg_B',
      'msg_C',
      'msg_C',
    ]);

    act(() => current().clearNotifications());
    expect(current().notifications).toEqual([]);
    expect(current().lastNotification).toBeNull();
  });

  it('does not reconnect when inline props are re-created with equal values', async () => {
    const view = setup({ topics: ['a'], deviceMeta: { v: 1 }, onNotification: () => undefined });
    await connected();
    view.rerender({ topics: ['a'], deviceMeta: { v: 1 }, onNotification: () => undefined, authToken: 'tok-2' });
    view.rerender({ clientOptions: { ...view.props.clientOptions } });
    await new Promise((r) => setTimeout(r, 20));
    expect(FakeSocket.instances).toHaveLength(1);
    expect(FakeSocket.last.closed).toBe(false);
  });

  it('uses the latest onNotification callback without reconnecting', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const view = setup({ onNotification: first });
    const socket = await connected();
    view.rerender({ onNotification: second });
    act(() => socket.serverSend(frame()));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('reads a fresh auth token on every request', async () => {
    let n = 0;
    const { http } = setup({ authToken: async () => `tok-${++n}` });
    const socket = await connected();
    expect(http.requests[0]?.headers['authorization']).toBe('Bearer tok-1');
    expect(new URL(socket.url).searchParams.get('access_token')).toBe('tok-2');
  });

  it('reconnects as a different user when userId changes', async () => {
    const view = setup();
    const first = await connected();
    view.rerender({ userId: 'u2' });
    expect(first.closed).toBe(true);
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
    expect(new URL(FakeSocket.last.url).searchParams.get('user_id')).toBe('u2');
    const register = view.http.requests.filter((r) => r.url.endsWith('/devices/register')).at(-1);
    expect((register?.body as { user_id: string }).user_id).toBe('u2');
  });

  it('disconnects and goes idle on logout (userId null)', async () => {
    const view = setup();
    const socket = await connected();
    view.rerender({ userId: null });
    expect(socket.closed).toBe(true);
    expect(current().status).toBe('idle');
    expect(current().deviceId).toBeNull();
    expect(current().isConnected).toBe(false);
  });

  it('closes the socket on unmount', async () => {
    const view = setup();
    const socket = await connected();
    view.unmount();
    expect(socket.closed).toBe(true);
  });

  it('reconnects immediately when the browser comes back online', async () => {
    setup({ clientOptions: { createWebSocket: (url) => new FakeSocket(url), fetch: recordingFetch().fetch, backoff: { initialMs: 60_000, maxMs: 60_000 } } });
    const socket = await connected();
    act(() => socket.serverClose(1006));
    expect(current().status).toBe('reconnecting');
    expect(FakeSocket.instances).toHaveLength(1);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
  });

  it('reconnects when the tab becomes visible again', async () => {
    setup({ clientOptions: { createWebSocket: (url) => new FakeSocket(url), fetch: recordingFetch().fetch, backoff: { initialMs: 60_000, maxMs: 60_000 } } });
    const socket = await connected();
    act(() => socket.serverClose(1006));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('surfaces registration auth failures', async () => {
    setup({}, {
      '/devices/register': () => Response.json({ error: { code: 'UNAUTHORIZED', message: 'bad token' } }, { status: 401 }),
    });
    await waitFor(() => expect(current().status).toBe('unauthorized'));
    expect(current().error?.message).toBe('bad token');
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it('unregister() removes the device and disconnects', async () => {
    const view = setup();
    const socket = await connected();
    await act(async () => {
      await current().unregister();
    });
    expect(socket.closed).toBe(true);
    const unregister = view.http.requests.find((r) => r.url.endsWith('/devices/unregister'));
    expect(unregister?.body).toEqual({ token: localStorage.getItem(DEVICE_ID_STORAGE_KEY) });
    expect(current().pushEnabled).toBe(false);
  });

  it('forwards notification taps from the service worker', async () => {
    env = installPushEnv({ permission: 'denied' });
    const onNotificationTap = vi.fn();
    setup({ onNotificationTap });
    await connected();
    const f = frame({ message_id: 'msg_tap' });
    act(() => {
      env?.container.dispatchEvent(new MessageEvent('message', { data: { type: SW_MESSAGE.CLICK, frame: f } }));
      env?.container.dispatchEvent(new MessageEvent('message', { data: { type: SW_MESSAGE.PUSH, frame: f } }));
      env?.container.dispatchEvent(new MessageEvent('message', { data: null }));
    });
    expect(onNotificationTap).toHaveBeenCalledTimes(1);
    expect(onNotificationTap).toHaveBeenCalledWith(f);
  });
});

describe('TingPingProvider with Web Push', () => {
  const vapidRoute = { '/vapid-public-key': () => Response.json({ public_key: VAPID_KEY }) };

  it('subscribes before the first registration when permission is already granted', async () => {
    env = installPushEnv({ permission: 'granted' });
    const view = setup({}, vapidRoute);
    await connected();
    const registers = view.http.requests.filter((r) => r.url.endsWith('/devices/register'));
    expect(registers).toHaveLength(1);
    expect((registers[0]?.body as { subscription: unknown }).subscription).toEqual({
      endpoint: 'https://push.example.net/sub/1',
      keys: { p256dh: 'p256dh-https://push.example.net/sub/1', auth: 'auth-https://push.example.net/sub/1' },
    });
    expect(current().pushEnabled).toBe(true);
    expect(current().pushPermission).toBe('granted');
  });

  it('uses the vapidPublicKey prop without asking the server', async () => {
    env = installPushEnv({ permission: 'granted' });
    const view = setup({ vapidPublicKey: VAPID_KEY, serviceWorkerUrl: '/push-sw.js' });
    await connected();
    expect(view.http.requests.some((r) => r.url.endsWith('/vapid-public-key'))).toBe(false);
    expect(env.container.register).toHaveBeenCalledWith('/push-sw.js', undefined);
  });

  it('does not prompt on mount by default', async () => {
    env = installPushEnv({ permission: 'default' });
    setup({}, vapidRoute);
    await connected();
    expect(env.notification.requestPermission).not.toHaveBeenCalled();
    expect(current().pushPermission).toBe('default');
    expect(current().pushEnabled).toBe(false);
  });

  it('requestPushPermission() prompts, subscribes and re-registers', async () => {
    env = installPushEnv({ permission: 'default', grant: 'granted' });
    const view = setup({}, vapidRoute);
    await connected();
    let result: string | undefined;
    await act(async () => {
      result = await current().requestPushPermission();
    });
    expect(result).toBe('granted');
    expect(current().pushPermission).toBe('granted');
    expect(current().pushEnabled).toBe(true);
    const registers = view.http.requests.filter((r) => r.url.endsWith('/devices/register'));
    expect(registers).toHaveLength(2);
    expect((registers[1]?.body as { subscription: { endpoint: string } }).subscription.endpoint).toBe(
      'https://push.example.net/sub/1',
    );
  });

  it('requestPushPermission() reports a denial without re-registering', async () => {
    env = installPushEnv({ permission: 'default', grant: 'denied' });
    const view = setup({}, vapidRoute);
    await connected();
    await act(async () => {
      await expect(current().requestPushPermission()).resolves.toBe('denied');
    });
    expect(current().pushEnabled).toBe(false);
    expect(view.http.requests.filter((r) => r.url.endsWith('/devices/register'))).toHaveLength(1);
  });

  it('autoRequestPermission prompts on mount', async () => {
    env = installPushEnv({ permission: 'default', grant: 'granted' });
    setup({ autoRequestPermission: true }, vapidRoute);
    await connected();
    expect(env.notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(current().pushEnabled).toBe(true);
  });

  it('enablePush=false never touches the push APIs', async () => {
    env = installPushEnv({ permission: 'granted' });
    setup({ enablePush: false }, vapidRoute);
    await connected();
    expect(env.container.register).not.toHaveBeenCalled();
    expect(current().pushEnabled).toBe(false);
  });

  it('still connects when the server has no VAPID key', async () => {
    env = installPushEnv({ permission: 'granted' });
    setup({}, { '/vapid-public-key': () => Response.json({ error: { code: 'NOT_FOUND', message: 'no' } }, { status: 404 }) });
    await connected();
    expect(current().pushEnabled).toBe(false);
    expect(current().error).toBeNull();
  });

  it('reports a push setup failure but still connects', async () => {
    env = installPushEnv({ permission: 'granted' });
    env.container.register.mockRejectedValueOnce(new Error('sw.js 404'));
    setup({}, vapidRoute);
    await connected();
    expect(current().error?.message).toBe('sw.js 404');
    expect(current().pushEnabled).toBe(false);
  });

  it('unregister() also drops the push subscription', async () => {
    env = installPushEnv({ permission: 'granted' });
    setup({}, vapidRoute);
    await connected();
    expect(env.current).not.toBeNull();
    await act(async () => {
      await current().unregister();
    });
    expect(env.current).toBeNull();
    expect(current().pushEnabled).toBe(false);
  });
});

describe('useTingPing', () => {
  it('throws outside a provider', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<Probe />)).toThrow(/inside <TingPingProvider>/);
    spy.mockRestore();
  });
});
