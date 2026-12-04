import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sealPayload } from '@tingping/core';
import { DEVICE_ID_STORAGE_KEY } from '../src/device-id.js';
import { generateEncryptionKey } from '../src/payload.js';
import {
  defaultPlatform,
  TingPingProvider,
  useTingPing,
  type TingPingContextValue,
  type TingPingProviderProps,
} from '../src/provider.js';
import { APNS_TOKEN, FakeSocket, frame, memoryStorage, recordingFetch } from './helpers.js';
import { mock, Platform } from './react-native-mock.js';

let ctx: TingPingContextValue | undefined;
function Probe(): null {
  ctx = useTingPing();
  return null;
}
const current = (): TingPingContextValue => {
  if (ctx === undefined) throw new Error('provider did not render');
  return ctx;
};

function setup(overrides: Partial<TingPingProviderProps> = {}, routes?: Parameters<typeof recordingFetch>[0]) {
  const http = recordingFetch(routes);
  const storage = memoryStorage();
  const props: TingPingProviderProps = {
    serverUrl: 'https://api.example.com/tingping',
    userId: 'u1',
    authToken: 'tok-1',
    storage,
    clientOptions: {
      createWebSocket: (url, headers) => new FakeSocket(url, headers),
      fetch: http.fetch,
      random: () => 0.5,
      backoff: { initialMs: 60_000, maxMs: 60_000 },
    },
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
  return { ...view, http, storage, props, rerender };
}

async function connected(count = 1): Promise<FakeSocket> {
  await waitFor(() => expect(FakeSocket.instances).toHaveLength(count));
  const socket = FakeSocket.last;
  act(() => socket.serverReady());
  expect(current().status).toBe('open');
  return socket;
}

beforeEach(() => {
  FakeSocket.reset();
  mock.reset();
  ctx = undefined;
});
afterEach(() => cleanup());

describe('defaultPlatform', () => {
  it.each([
    ['ios', 'ios'],
    ['android', 'android'],
    ['web', 'web'],
    ['windows', 'android'],
    ['macos', 'android'],
  ])('%s -> %s', (os, expected) => {
    expect(defaultPlatform(os)).toBe(expected);
  });

  it('reads Platform.OS by default', () => {
    Platform.OS = 'android';
    expect(defaultPlatform()).toBe('android');
  });
});

describe('TingPingProvider (React Native)', () => {
  it('registers the APNs token on iOS and sends the auth header on the socket', async () => {
    const { http } = setup({ getPushToken: async () => APNS_TOKEN, encryptionKey: null, topics: ['t'] });
    const socket = await connected();
    expect(current().deviceId).toBe(APNS_TOKEN);
    expect(current().deviceIdSource).toBe('apns');
    const register = http.requests.find((r) => r.url.endsWith('/devices/register'));
    expect(register?.headers['authorization']).toBe('Bearer tok-1');
    expect(register?.body).toMatchObject({ platform: 'ios', token: APNS_TOKEN, subscription: null, topics: ['t'] });
    expect(socket.headers).toEqual({ authorization: 'Bearer tok-1' });
    expect(new URL(socket.url).searchParams.get('device_id')).toBe(APNS_TOKEN);
  });

  it('uses a stored generated id on Android', async () => {
    Platform.OS = 'android';
    const { http, storage } = setup();
    await connected();
    const id = storage.map.get(DEVICE_ID_STORAGE_KEY);
    expect(id).toMatch(/^android_/);
    expect(current().deviceId).toBe(id);
    expect(current().deviceIdSource).toBe('generated');
    expect(http.requests[0]?.body).toMatchObject({ platform: 'android', token: id });
  });

  it('registers the encryption key', async () => {
    const key = generateEncryptionKey();
    const { http } = setup({ deviceId: 'dev-1', encryptionKey: key });
    await connected();
    expect(http.requests[0]?.body).toMatchObject({ token: 'dev-1', encryption_key: key });
    expect(current().deviceIdSource).toBe('explicit');
  });

  it('collects notifications and ACKs them', async () => {
    const onNotification = vi.fn();
    setup({ deviceId: 'dev-1', onNotification, maxNotifications: 1 });
    const socket = await connected();
    act(() => socket.serverSend(frame({ message_id: 'msg_1' })));
    act(() => socket.serverSend(frame({ message_id: 'msg_2' })));
    expect(onNotification).toHaveBeenCalledTimes(2);
    expect(current().notifications.map((f) => f.message_id)).toEqual(['msg_2']);
    expect(socket.sent.filter((f) => f.type === 'ACK')).toHaveLength(2);
    act(() => current().clearNotifications());
    expect(current().lastNotification).toBeNull();
  });

  it('disconnects in the background on iOS and reconnects when active', async () => {
    setup({ deviceId: 'dev-1' });
    const socket = await connected();
    act(() => mock.setAppState('inactive'));
    expect(socket.closed).toBe(false);
    act(() => mock.setAppState('background'));
    expect(socket.closed).toBe(true);
    expect(current().status).toBe('closed');
    act(() => mock.setAppState('active'));
    await connected(2);
  });

  it('keeps the socket in the background on Android', async () => {
    Platform.OS = 'android';
    setup({ deviceId: 'dev-1' });
    const socket = await connected();
    act(() => mock.setAppState('background'));
    expect(socket.closed).toBe(false);
    expect(current().isConnected).toBe(true);
  });

  it('disconnectInBackground overrides the platform default', async () => {
    Platform.OS = 'android';
    setup({ deviceId: 'dev-1', disconnectInBackground: true });
    const socket = await connected();
    act(() => mock.setAppState('background'));
    expect(socket.closed).toBe(true);
  });

  it('reconnects immediately on foreground after a drop', async () => {
    Platform.OS = 'android';
    setup({ deviceId: 'dev-1' });
    const socket = await connected();
    act(() => socket.serverClose(1006));
    expect(current().status).toBe('reconnecting');
    act(() => mock.setAppState('active'));
    await connected(2);
  });

  it('picks up a rotated APNs token when the app returns to the foreground', async () => {
    let token = APNS_TOKEN;
    const { http } = setup({ getPushToken: async () => token });
    const first = await connected();
    token = 'ab'.repeat(32);
    act(() => mock.setAppState('background'));
    act(() => mock.setAppState('active'));
    await waitFor(() => expect(current().deviceId).toBe(token));
    expect(first.closed).toBe(true);
    const tokens = http.requests.filter((r) => r.url.endsWith('/devices/register')).map((r) => (r.body as { token: string }).token);
    expect(tokens).toContain(token);
    await waitFor(() => expect(FakeSocket.last.url).toContain(`device_id=${token}`));
  });

  it('reconnect() connects even after a background disconnect', async () => {
    setup({ deviceId: 'dev-1' });
    await connected();
    act(() => mock.setAppState('background'));
    act(() => current().reconnect());
    await connected(2);
  });

  it('removes its AppState listener on unmount and logout', async () => {
    const view = setup({ deviceId: 'dev-1' });
    const socket = await connected();
    expect(mock.listenerCount()).toBe(1);
    view.rerender({ userId: null });
    expect(socket.closed).toBe(true);
    expect(current().status).toBe('idle');
    expect(current().deviceId).toBeNull();
    expect(mock.listenerCount()).toBe(0);
    view.rerender({ userId: 'u1' });
    await connected(2);
    view.unmount();
    expect(mock.listenerCount()).toBe(0);
  });

  it('does not reconnect for equal inline props', async () => {
    const view = setup({ deviceId: 'dev-1', topics: ['a'], deviceMeta: { m: 1 } });
    await connected();
    view.rerender({ deviceId: 'dev-1', topics: ['a'], deviceMeta: { m: 1 }, onNotification: () => undefined });
    await new Promise((r) => setTimeout(r, 20));
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('unregister() removes the device and disconnects', async () => {
    const view = setup({ deviceId: 'dev-1' });
    const socket = await connected();
    await act(async () => {
      await current().unregister();
    });
    expect(socket.closed).toBe(true);
    expect(view.http.requests.at(-1)).toMatchObject({ body: { token: 'dev-1' } });
    expect(view.http.requests.at(-1)?.url).toMatch(/\/devices\/unregister$/);
  });

  it('reports getPushToken failures but still connects WebSocket-only', async () => {
    setup({
      getPushToken: async () => {
        throw new Error('no entitlement');
      },
    });
    await waitFor(() => expect(current().error?.message).toBe('no entitlement'));
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    expect(current().deviceIdSource).toBe('generated');
    expect(current().deviceId).toMatch(/^ios_/);
  });

  it('surfaces registration auth failures', async () => {
    setup({ deviceId: 'dev-1' }, {
      '/devices/register': () => Response.json({ error: { code: 'UNAUTHORIZED', message: 'expired' } }, { status: 401 }),
    });
    await waitFor(() => expect(current().status).toBe('unauthorized'));
    expect(current().error?.message).toBe('expired');
  });
});

describe('notification taps', () => {
  function tapSource() {
    let handler: ((payload: unknown) => void) | undefined;
    const unsubscribe = vi.fn();
    const subscribe = vi.fn((h: (payload: unknown) => void) => {
      handler = h;
      return unsubscribe;
    });
    return {
      subscribe,
      unsubscribe,
      tap: (payload: unknown) => {
        if (handler === undefined) throw new Error('not subscribed');
        handler(payload);
      },
    };
  }

  it('delivers tapped alert pushes and reconnects', async () => {
    const taps = tapSource();
    const onNotificationTap = vi.fn();
    setup({ deviceId: 'dev-1', subscribeToNotificationTaps: taps.subscribe, onNotificationTap });
    const socket = await connected();
    act(() => mock.setAppState('background'));
    expect(socket.closed).toBe(true);
    const f = frame({ message_id: 'msg_tap' });
    act(() => taps.tap({ aps: { alert: { title: 'Hello', body: 'World' } }, tp: f }));
    await waitFor(() => expect(onNotificationTap).toHaveBeenCalledWith(f));
    await connected(2);
  });

  it('decrypts tapped encrypted pushes', async () => {
    const taps = tapSource();
    const onNotificationTap = vi.fn();
    const key = generateEncryptionKey();
    setup({ deviceId: 'dev-1', encryptionKey: key, subscribeToNotificationTaps: taps.subscribe, onNotificationTap });
    await connected();
    const f = frame({ message_id: 'msg_secret' });
    act(() => taps.tap({ aps: { 'mutable-content': 1 }, tp_enc: sealPayload(key, JSON.stringify(f)) }));
    await waitFor(() => expect(onNotificationTap).toHaveBeenCalledWith(f));
  });

  it('reports undecryptable pushes and ignores foreign ones', async () => {
    const taps = tapSource();
    const onNotificationTap = vi.fn();
    setup({ deviceId: 'dev-1', encryptionKey: generateEncryptionKey(), subscribeToNotificationTaps: taps.subscribe, onNotificationTap });
    await connected();
    act(() => taps.tap({ aps: { alert: 'from someone else' } }));
    act(() => taps.tap({ tp_enc: sealPayload(generateEncryptionKey(), '{}') }));
    await waitFor(() => expect(current().error).not.toBeNull());
    expect(onNotificationTap).not.toHaveBeenCalled();
  });

  it('unsubscribes on unmount', async () => {
    const taps = tapSource();
    const view = setup({ deviceId: 'dev-1', subscribeToNotificationTaps: taps.subscribe });
    await connected();
    view.unmount();
    expect(taps.unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('useTingPing', () => {
  it('throws outside a provider', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<Probe />)).toThrow(/inside <TingPingProvider>/);
    spy.mockRestore();
  });
});
