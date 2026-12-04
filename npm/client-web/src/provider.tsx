import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  TingPingClient,
  type AuthTokenSource,
  type ConnectionStatus,
  type NotificationFrame,
  type TingPingClientOptions,
} from '@tingping/client-core';
import { getOrCreateDeviceId } from './device-id.js';
import {
  currentPushPermission,
  fetchVapidPublicKey,
  isPushSupported,
  subscribeToPush,
  unsubscribeFromPush,
  type PushPermission,
} from './push.js';
import { SW_MESSAGE } from './sw-handlers.js';

export interface TingPingProviderProps {
  /** Base URL of the tingping endpoints, e.g. `https://api.example.com/tingping`. */
  serverUrl: string;
  /** The signed-in user. Nothing connects while it is empty (logged out). */
  userId: string | null | undefined;
  /** Your bearer token (or a function returning a fresh one). */
  authToken?: AuthTokenSource;
  tenantId?: string | null;
  topics?: string[];
  deviceMeta?: Record<string, unknown>;
  /** Subscribe to Web Push when permission is granted. Default true. */
  enablePush?: boolean;
  /** VAPID public key; fetched from the server when omitted. */
  vapidPublicKey?: string;
  /** Where the tingping service worker is served. Default `/sw.js`. */
  serviceWorkerUrl?: string;
  /** Ask for notification permission on mount. Default false: call `requestPushPermission()` from a click. */
  autoRequestPermission?: boolean;
  /** Every new notification received over the WebSocket. */
  onNotification?: (frame: NotificationFrame) => void;
  /** The user tapped a system notification while the app was open. */
  onNotificationTap?: (frame: NotificationFrame) => void;
  /** How many recent notifications to keep in context. Default 50. */
  maxNotifications?: number;
  /** Low-level overrides (custom WebSocket/fetch, backoff), mainly for tests. */
  clientOptions?: Partial<
    Pick<TingPingClientOptions, 'createWebSocket' | 'fetch' | 'backoff' | 'heartbeatIntervalMs' | 'pongTimeoutMs' | 'random'>
  >;
  children?: ReactNode;
}

export interface TingPingContextValue {
  status: ConnectionStatus;
  isConnected: boolean;
  lastNotification: NotificationFrame | null;
  notifications: NotificationFrame[];
  error: Error | null;
  deviceId: string | null;
  pushPermission: PushPermission;
  /** Whether a Web Push subscription is registered for this device. */
  pushEnabled: boolean;
  /** Asks for notification permission (call from a user gesture) and subscribes on success. */
  requestPushPermission(): Promise<PushPermission>;
  /** Unregisters this device (e.g. on logout), disconnects and drops the push subscription. */
  unregister(): Promise<void>;
  clearNotifications(): void;
}

const TingPingContext = createContext<TingPingContextValue | null>(null);

function stableKey(value: unknown): string {
  return JSON.stringify(value ?? null);
}

/**
 * Declarative tingping for React web apps: registers the browser, keeps a live
 * WebSocket, wires Web Push and exposes everything through `useTingPing()`.
 */
export function TingPingProvider(props: TingPingProviderProps): ReactNode {
  const {
    serverUrl,
    userId,
    tenantId = null,
    enablePush = true,
    vapidPublicKey,
    serviceWorkerUrl = '/sw.js',
    autoRequestPermission = false,
    children,
  } = props;

  const [status, setStatus] = useState<ConnectionStatus>('idle');
  const [notifications, setNotifications] = useState<NotificationFrame[]>([]);
  const [error, setError] = useState<Error | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [pushPermission, setPushPermission] = useState<PushPermission>(() => currentPushPermission());
  const [pushEnabled, setPushEnabled] = useState(false);

  // Callbacks and object props live in refs so that inline values do not reconnect.
  const latest = useRef(props);
  latest.current = props;
  const clientRef = useRef<TingPingClient | null>(null);
  const topicsKey = stableKey(props.topics);
  const metaKey = stableKey(props.deviceMeta);
  const optionsKey = stableKey(Object.keys(props.clientOptions ?? {}));

  const subscribe = useCallback(
    async (requestPermission: boolean): Promise<boolean> => {
      if (!enablePush || !isPushSupported()) return false;
      const fetchImpl = latest.current.clientOptions?.fetch ?? fetch;
      const key = vapidPublicKey ?? (await fetchVapidPublicKey(serverUrl, fetchImpl));
      if (key === null) return false;
      const subscription = await subscribeToPush({ vapidPublicKey: key, serviceWorkerUrl, requestPermission });
      setPushPermission(currentPushPermission());
      if (subscription === null) return false;
      clientRef.current?.setSubscription(subscription);
      setPushEnabled(true);
      return true;
    },
    [enablePush, vapidPublicKey, serverUrl, serviceWorkerUrl],
  );

  useEffect(() => {
    if (!userId) {
      setStatus('idle');
      setDeviceId(null);
      return undefined;
    }
    let cancelled = false;
    const id = getOrCreateDeviceId();
    setDeviceId(id);
    setError(null);
    const current = latest.current;
    const client = new TingPingClient({
      serverUrl,
      userId,
      tenantId,
      deviceId: id,
      platform: 'web',
      authToken: async () => {
        const source = latest.current.authToken;
        return typeof source === 'function' ? source() : source;
      },
      topics: current.topics ?? [],
      deviceMeta: current.deviceMeta ?? {},
      ...current.clientOptions,
    });
    clientRef.current = client;
    const offs = [
      client.on('status', (s) => {
        if (!cancelled) setStatus(s);
      }),
      client.on('notification', (frame) => {
        if (cancelled) return;
        setNotifications((list) => [frame, ...list].slice(0, Math.max(1, latest.current.maxNotifications ?? 50)));
        latest.current.onNotification?.(frame);
      }),
      client.on('error', (e) => {
        if (!cancelled) setError(e);
      }),
    ];

    void (async () => {
      try {
        if (currentPushPermission() === 'granted' || autoRequestPermission) await subscribe(autoRequestPermission);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e : new Error(String(e)));
      }
      if (!cancelled) await client.start();
    })();

    const reconnect = (): void => client.reconnectNow();
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') client.reconnectNow();
    };
    globalThis.addEventListener?.('online', reconnect);
    globalThis.document?.addEventListener('visibilitychange', onVisibility);

    return () => {
      cancelled = true;
      for (const off of offs) off();
      client.disconnect();
      if (clientRef.current === client) clientRef.current = null;
      globalThis.removeEventListener?.('online', reconnect);
      globalThis.document?.removeEventListener('visibilitychange', onVisibility);
    };
    // Object props are compared by value (topicsKey, metaKey, optionsKey); callbacks are read from `latest`.
  }, [serverUrl, userId, tenantId, topicsKey, metaKey, optionsKey, subscribe, autoRequestPermission]);

  useEffect(() => {
    const container = (globalThis.navigator as Navigator | undefined)?.serviceWorker;
    if (container === undefined) return undefined;
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: string; frame?: NotificationFrame } | null;
      if (data?.type === SW_MESSAGE.CLICK && data.frame) latest.current.onNotificationTap?.(data.frame);
    };
    container.addEventListener('message', onMessage);
    return () => container.removeEventListener('message', onMessage);
  }, []);

  const requestPushPermission = useCallback(async (): Promise<PushPermission> => {
    try {
      if (await subscribe(true)) await clientRef.current?.register();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    }
    const permission = currentPushPermission();
    setPushPermission(permission);
    return permission;
  }, [subscribe]);

  const unregister = useCallback(async (): Promise<void> => {
    await clientRef.current?.unregister();
    try {
      await unsubscribeFromPush(serviceWorkerUrl);
    } finally {
      setPushEnabled(false);
    }
  }, [serviceWorkerUrl]);

  const clearNotifications = useCallback(() => setNotifications([]), []);

  const value = useMemo<TingPingContextValue>(
    () => ({
      status,
      isConnected: status === 'open',
      lastNotification: notifications[0] ?? null,
      notifications,
      error,
      deviceId,
      pushPermission,
      pushEnabled,
      requestPushPermission,
      unregister,
      clearNotifications,
    }),
    [status, notifications, error, deviceId, pushPermission, pushEnabled, requestPushPermission, unregister, clearNotifications],
  );

  return <TingPingContext.Provider value={value}>{children}</TingPingContext.Provider>;
}

/** Live tingping state for the nearest `<TingPingProvider>`. */
export function useTingPing(): TingPingContextValue {
  const value = useContext(TingPingContext);
  if (value === null) throw new Error('useTingPing() must be used inside <TingPingProvider>');
  return value;
}
