import type { NotificationFrame } from '@tingping/client-core';

/**
 * Service worker logic, kept free of global state so it can be unit-tested.
 * `sw.ts` wires these handlers to the real `push` and `notificationclick` events.
 */

export const SW_MESSAGE = {
  /** Posted to open windows for every push that arrives. */
  PUSH: 'TINGPING_PUSH',
  /** Posted to open windows when the user taps a notification. */
  CLICK: 'TINGPING_NOTIFICATION_CLICK',
} as const;

export interface SwClientLike {
  url: string;
  focused?: boolean;
  visibilityState?: string;
  postMessage(message: unknown): void;
  focus?(): Promise<unknown>;
}

export interface SwScopeLike {
  location: { origin: string };
  registration: { showNotification(title: string, options?: Record<string, unknown>): Promise<void> };
  clients: {
    matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<readonly SwClientLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
}

export interface SwOptions {
  /** Title for data-only pushes that arrive while no window is visible. Default "New update". */
  fallbackTitle?: string;
  /** Badge icon URL for every notification. */
  badge?: string;
}

/** Parses a push message body into a NOTIFICATION frame, or null. */
export function parsePushPayload(text: string | null | undefined): NotificationFrame | null {
  if (text === null || text === undefined || text === '') return null;
  try {
    const value = JSON.parse(text) as Partial<NotificationFrame> | null;
    if (value === null || typeof value !== 'object' || value.type !== 'NOTIFICATION' || typeof value.message_id !== 'string') {
      return null;
    }
    return value as NotificationFrame;
  } catch {
    return null;
  }
}

/** The `showNotification` arguments for a frame with visible content. */
export function notificationOptions(frame: NotificationFrame, options: SwOptions = {}): { title: string; options: Record<string, unknown> } | null {
  if (frame.notification === null) return null;
  const out: Record<string, unknown> = {
    body: frame.notification.body,
    tag: frame.collapse_key ?? frame.message_id,
    renotify: frame.collapse_key !== null,
    timestamp: frame.timestamp,
    data: { frame },
  };
  if (frame.notification.icon !== null) out['icon'] = frame.notification.icon;
  if (options.badge !== undefined) out['badge'] = options.badge;
  return { title: frame.notification.title, options: out };
}

/** Resolves a click_action into a safe same-origin or http(s) URL. */
export function resolveClickUrl(clickAction: string | null | undefined, origin: string): string {
  const fallback = new URL('/', origin).href;
  if (!clickAction) return fallback;
  try {
    const url = new URL(clickAction, origin);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : fallback;
  } catch {
    return fallback;
  }
}

async function windows(scope: SwScopeLike): Promise<readonly SwClientLike[]> {
  return scope.clients.matchAll({ type: 'window', includeUncontrolled: true });
}

/** Handles a `push` event. */
export async function handlePush(scope: SwScopeLike, text: string | null, options: SwOptions = {}): Promise<void> {
  const frame = parsePushPayload(text);
  if (frame === null) return;
  const clients = await windows(scope);
  for (const client of clients) client.postMessage({ type: SW_MESSAGE.PUSH, frame });
  const visible = notificationOptions(frame, options);
  if (visible !== null) {
    await scope.registration.showNotification(visible.title, visible.options);
    return;
  }
  // Data-only push: open windows got it via postMessage. Browsers require a visible
  // notification for every push, so show a quiet one when nothing is on screen.
  const onScreen = clients.some((c) => c.focused === true || c.visibilityState === 'visible');
  if (!onScreen) {
    await scope.registration.showNotification(options.fallbackTitle ?? 'New update', {
      tag: 'tingping-data',
      silent: true,
      data: { frame },
    });
  }
}

/** Handles a `notificationclick` event, given the notification's `data`. */
export async function handleNotificationClick(scope: SwScopeLike, data: unknown): Promise<void> {
  const frame = (data as { frame?: NotificationFrame } | null)?.frame ?? null;
  const target = resolveClickUrl(frame?.notification?.click_action, scope.location.origin);
  const clients = await windows(scope);
  const sameOrigin = clients.filter((c) => {
    try {
      return new URL(c.url).origin === scope.location.origin;
    } catch {
      return false;
    }
  });
  if (sameOrigin.length > 0) {
    // An app window is open: focus it and let the app route (no full reload).
    const client = sameOrigin.find((c) => c.focused === true) ?? sameOrigin[0]!;
    client.postMessage({ type: SW_MESSAGE.CLICK, frame });
    await client.focus?.();
    return;
  }
  await scope.clients.openWindow(target);
}
