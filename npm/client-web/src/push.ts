import type { WebPushSubscriptionJSON } from '@tingping/client-core';

/** Whether this browser supports Service Workers + Push API + Notifications. */
export function isPushSupported(): boolean {
  const g = globalThis as {
    navigator?: { serviceWorker?: unknown };
    PushManager?: unknown;
    Notification?: unknown;
  };
  return g.navigator?.serviceWorker !== undefined && g.PushManager !== undefined && g.Notification !== undefined;
}

export type PushPermission = NotificationPermission | 'unsupported';

export function currentPushPermission(): PushPermission {
  if (!isPushSupported()) return 'unsupported';
  return Notification.permission;
}

/** Decodes a URL-safe base64 VAPID key into the bytes `applicationServerKey` expects. */
export function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const standard = padded.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(standard);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

/** Fetches the server's VAPID public key; null when Web Push is not configured. */
export async function fetchVapidPublicKey(serverUrl: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const base = serverUrl.endsWith('/') ? serverUrl.slice(0, -1) : serverUrl;
  const response = await fetchImpl(`${base}/vapid-public-key`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`fetching the VAPID key failed with HTTP ${response.status}`);
  const body = (await response.json()) as { public_key?: unknown };
  return typeof body.public_key === 'string' ? body.public_key : null;
}

function waitForActivation(registration: ServiceWorkerRegistration): Promise<void> {
  if (registration.active !== null) return Promise.resolve();
  const worker = registration.installing ?? registration.waiting;
  if (worker === null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onChange = (): void => {
      if (worker.state === 'activated') {
        worker.removeEventListener('statechange', onChange);
        resolve();
      } else if (worker.state === 'redundant') {
        worker.removeEventListener('statechange', onChange);
        reject(new Error('the tingping service worker failed to install'));
      }
    };
    worker.addEventListener('statechange', onChange);
  });
}

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (a === null || a === undefined) return false;
  const left = new Uint8Array(a);
  if (left.length !== b.length) return false;
  return left.every((value, index) => value === b[index]);
}

export interface SubscribeOptions {
  vapidPublicKey: string;
  /** URL of the service worker script. Default `/sw.js`. */
  serviceWorkerUrl?: string;
  serviceWorkerScope?: string;
  /** Ask for permission when it is still `default`. Browsers may require a user gesture. */
  requestPermission?: boolean;
}

/**
 * Registers the service worker and returns a Web Push subscription for the given
 * VAPID key, reusing the current one when it matches. Returns null when push is
 * unsupported or permission is not granted.
 */
export async function subscribeToPush(options: SubscribeOptions): Promise<WebPushSubscriptionJSON | null> {
  if (!isPushSupported()) return null;
  let permission = Notification.permission;
  if (permission === 'default' && options.requestPermission === true) {
    permission = await Notification.requestPermission();
  }
  if (permission !== 'granted') return null;

  const registration = await navigator.serviceWorker.register(
    options.serviceWorkerUrl ?? '/sw.js',
    options.serviceWorkerScope === undefined ? undefined : { scope: options.serviceWorkerScope },
  );
  await waitForActivation(registration);
  const key = urlBase64ToUint8Array(options.vapidPublicKey);
  let subscription = await registration.pushManager.getSubscription();
  if (subscription !== null && !sameKey(subscription.options.applicationServerKey, key)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const json = subscription.toJSON();
  if (!json.endpoint || !json.keys?.['p256dh'] || !json.keys['auth']) {
    throw new Error('the browser returned an incomplete push subscription');
  }
  return { endpoint: json.endpoint, keys: { p256dh: json.keys['p256dh'], auth: json.keys['auth'] } };
}

/** Removes the browser's push subscription, if any. */
export async function unsubscribeFromPush(serviceWorkerUrl = '/sw.js'): Promise<boolean> {
  if (!isPushSupported()) return false;
  const registration = await navigator.serviceWorker.getRegistration(serviceWorkerUrl);
  const subscription = await registration?.pushManager.getSubscription();
  return subscription ? subscription.unsubscribe() : false;
}
