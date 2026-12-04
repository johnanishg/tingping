import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState, Platform } from 'react-native';
import {
  TingPingClient,
  type AuthTokenSource,
  type ConnectionStatus,
  type NotificationFrame,
  type Platform as TingPingPlatform,
  type TingPingClientOptions,
} from '@tingping/client-core';
import { resolveDeviceId, type AsyncKeyValueStorage, type PushTokenSource, type ResolvedDeviceId } from './device-id.js';
import { frameFromPushPayload } from './payload.js';

export interface TingPingProviderProps {
  /** Base URL of the tingping endpoints, e.g. `https://api.example.com/tingping`. */
  serverUrl: string;
  /** The signed-in user. Nothing connects while it is empty (logged out). */
  userId: string | null | undefined;
  /** Your bearer token (or a function returning a fresh one). Sent as a header on HTTP and the WebSocket. */
  authToken?: AuthTokenSource;
  tenantId?: string | null;
  topics?: string[];
  deviceMeta?: Record<string, unknown>;
  /** Overrides `Platform.OS` (`ios` → `ios`, `web` → `web`, anything else → `android`). */
  platform?: TingPingPlatform;
  /** Your own stable device id. When set, `getPushToken` and `storage` are not used. */
  deviceId?: string;
  /**
   * iOS: returns the APNs device token (hex), e.g. from
   * `Notifications.getDevicePushTokenAsync()` or your push library. Without it the
   * device is WebSocket-only and cannot be woken in the background.
   */
  getPushToken?: PushTokenSource;
  /** Persists the generated device id (Android, iOS without APNs). AsyncStorage fits. */
  storage?: AsyncKeyValueStorage;
  /** Base64 AES-256 key: the server then encrypts APNs payloads for your Notification Service Extension. */
  encryptionKey?: string | null;
  /**
   * Close the socket when the app moves to the background. Default: true on iOS (the
   * OS suspends the app; APNs covers the gap), false elsewhere (keep it open from a
   * foreground service).
   */
  disconnectInBackground?: boolean;
  /**
   * Wires your push library's "notification opened" listener: call `handler` with the
   * push payload (`userInfo`) and return an unsubscribe function.
   */
  subscribeToNotificationTaps?: (handler: (payload: unknown) => void) => () => void;
  /** Every new notification received over the WebSocket. */
  onNotification?: (frame: NotificationFrame) => void;
  /** The user opened a system notification sent by tingping. */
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
  /** `apns` when APNs can wake this device; anything else means WebSocket-only. */
  deviceIdSource: ResolvedDeviceId['source'] | null;
  /** Connects now, e.g. from a background-push handler or after the network returns. */
  reconnect(): void;
  /** Unregisters this device (e.g. on logout) and disconnects. */
  unregister(): Promise<void>;
  clearNotifications(): void;
}

const TingPingContext = createContext<TingPingContextValue | null>(null);

function stableKey(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/** Maps `Platform.OS` to a tingping platform. */
export function defaultPlatform(os: string = Platform.OS): TingPingPlatform {
  if (os === 'ios') return 'ios';
  if (os === 'web') return 'web';
  return 'android';
}

/**
 * Declarative tingping for React Native: registers the device, keeps a WebSocket open
 * while the app is in use (reconnecting on foreground) and exposes it through `useTingPing()`.
 */
export function TingPingProvider(props: TingPingProviderProps): ReactNode {
  const { serverUrl, userId, tenantId = null, encryptionKey = null, children } = props;
  const platform = props.platform ?? defaultPlatform();

  const [status, setStatus] = useState<ConnectionStatus>('idle');
  const [notifications, setNotifications] = useState<NotificationFrame[]>([]);
  const [error, setError] = useState<Error | null>(null);
  const [resolved, setResolved] = useState<ResolvedDeviceId | null>(null);

  const latest = useRef(props);
  latest.current = props;
  const clientRef = useRef<TingPingClient | null>(null);
  const topicsKey = stableKey(props.topics);
  const metaKey = stableKey(props.deviceMeta);
  const optionsKey = stableKey(Object.keys(props.clientOptions ?? {}));
  const hasStorage = props.storage !== undefined;
  const hasPushToken = props.getPushToken !== undefined;

  // 1. Work out the device token (explicit id, APNs token or stored generated id).
  const resolve = useCallback(async (): Promise<ResolvedDeviceId> => {
    const current = latest.current;
    return resolveDeviceId({
      platform,
      ...(current.deviceId === undefined ? {} : { deviceId: current.deviceId }),
      ...(current.getPushToken === undefined ? {} : { getPushToken: current.getPushToken }),
      ...(current.storage === undefined ? {} : { storage: current.storage }),
    });
  }, [platform]);

  useEffect(() => {
    if (!userId) {
      setResolved(null);
      return undefined;
    }
    let cancelled = false;
    setError(null);
    void resolve().then((result) => {
      if (cancelled) return;
      if (result.error !== undefined) setError(result.error);
      setResolved((prev) => (prev?.deviceId === result.deviceId && prev.source === result.source ? prev : result));
    });
    return () => {
      cancelled = true;
    };
  }, [userId, resolve, props.deviceId, hasStorage, hasPushToken]);

  const deviceId = userId ? (resolved?.deviceId ?? null) : null;

  // 2. One client per (server, user, device); inline props do not reconnect.
  useEffect(() => {
    if (!userId || deviceId === null) {
      setStatus('idle');
      return undefined;
    }
    let cancelled = false;
    const current = latest.current;
    const client = new TingPingClient({
      serverUrl,
      userId,
      tenantId,
      deviceId,
      platform,
      authToken: async () => {
        const source = latest.current.authToken;
        return typeof source === 'function' ? source() : source;
      },
      topics: current.topics ?? [],
      deviceMeta: current.deviceMeta ?? {},
      encryptionKey,
      sendAuthHeaderOnSocket: true,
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
    void client.start();

    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        client.connect();
        client.reconnectNow();
        // The APNs token can rotate; pick up a new one when the app comes back.
        if (latest.current.getPushToken !== undefined && latest.current.deviceId === undefined) {
          void resolve().then((result) => {
            if (!cancelled && result.deviceId !== deviceId && result.source === 'apns') setResolved(result);
          });
        }
      } else if (state === 'background') {
        const disconnect = latest.current.disconnectInBackground ?? platform === 'ios';
        if (disconnect) client.disconnect();
      }
    });

    return () => {
      cancelled = true;
      subscription.remove();
      for (const off of offs) off();
      client.disconnect();
      if (clientRef.current === client) clientRef.current = null;
    };
    // Object props are compared by value (topicsKey, metaKey, optionsKey); callbacks are read from `latest`.
  }, [serverUrl, userId, tenantId, deviceId, platform, encryptionKey, topicsKey, metaKey, optionsKey, resolve]);

  // 3. Taps on system notifications.
  const subscribeToTaps = props.subscribeToNotificationTaps;
  useEffect(() => {
    if (subscribeToTaps === undefined) return undefined;
    let active = true;
    const unsubscribe = subscribeToTaps((payload) => {
      frameFromPushPayload(payload, latest.current.encryptionKey).then(
        (frame) => {
          if (active && frame !== null) latest.current.onNotificationTap?.(frame);
        },
        (e: unknown) => {
          if (active) setError(asError(e));
        },
      );
      // The app was opened from a notification: make sure buffered frames arrive.
      clientRef.current?.connect();
      clientRef.current?.reconnectNow();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [subscribeToTaps]);

  const reconnect = useCallback(() => {
    clientRef.current?.connect();
    clientRef.current?.reconnectNow();
  }, []);

  const unregister = useCallback(async (): Promise<void> => {
    await clientRef.current?.unregister();
  }, []);

  const clearNotifications = useCallback(() => setNotifications([]), []);

  const value = useMemo<TingPingContextValue>(
    () => ({
      status: deviceId === null ? 'idle' : status,
      isConnected: deviceId !== null && status === 'open',
      lastNotification: notifications[0] ?? null,
      notifications,
      error,
      deviceId,
      deviceIdSource: deviceId === null ? null : (resolved?.source ?? null),
      reconnect,
      unregister,
      clearNotifications,
    }),
    [status, notifications, error, deviceId, resolved, reconnect, unregister, clearNotifications],
  );

  return <TingPingContext.Provider value={value}>{children}</TingPingContext.Provider>;
}

/** Live tingping state for the nearest `<TingPingProvider>`. */
export function useTingPing(): TingPingContextValue {
  const value = useContext(TingPingContext);
  if (value === null) throw new Error('useTingPing() must be used inside <TingPingProvider>');
  return value;
}
