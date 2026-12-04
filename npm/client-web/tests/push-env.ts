import { vi } from 'vitest';

/** A fake PushSubscription. */
export function fakeSubscription(endpoint: string, key: Uint8Array | null) {
  return {
    endpoint,
    options: { applicationServerKey: key === null ? null : key.slice().buffer },
    unsubscribe: vi.fn(async () => true),
    toJSON: (): { endpoint: string; keys: Partial<Record<'p256dh' | 'auth', string>> } => ({
      endpoint,
      keys: { p256dh: `p256dh-${endpoint}`, auth: `auth-${endpoint}` },
    }),
  };
}

export type FakeSubscription = ReturnType<typeof fakeSubscription>;

export class FakeWorker extends EventTarget {
  constructor(public state: string) {
    super();
  }
  transition(state: string): void {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}

export interface PushEnvOptions {
  permission?: NotificationPermission;
  /** What `Notification.requestPermission()` resolves to. */
  grant?: NotificationPermission;
  existing?: FakeSubscription | null;
  /** The registration starts with this installing worker instead of an active one. */
  installing?: FakeWorker;
}

/** Installs Notification, PushManager and navigator.serviceWorker fakes on the jsdom globals. */
export function installPushEnv(options: PushEnvOptions = {}) {
  const notification = {
    permission: options.permission ?? 'default',
    requestPermission: vi.fn(async (): Promise<NotificationPermission> => {
      notification.permission = options.grant ?? 'granted';
      return notification.permission;
    }),
  };
  let current: FakeSubscription | null = options.existing ?? null;
  const created: FakeSubscription[] = [];
  const pushManager = {
    getSubscription: vi.fn(async () => current),
    subscribe: vi.fn(async (opts: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }) => {
      const sub = fakeSubscription(`https://push.example.net/sub/${created.length + 1}`, opts.applicationServerKey);
      created.push(sub);
      current = sub;
      sub.unsubscribe.mockImplementation(async () => {
        if (current === sub) current = null;
        return true;
      });
      return sub;
    }),
  };
  if (current !== null) {
    const existing = current;
    existing.unsubscribe.mockImplementation(async () => {
      if (current === existing) current = null;
      return true;
    });
  }
  const registration = {
    active: options.installing === undefined ? new FakeWorker('activated') : null,
    installing: options.installing ?? null,
    waiting: null,
    pushManager,
  };
  const container = new EventTarget() as EventTarget & {
    register: ReturnType<typeof vi.fn>;
    getRegistration: ReturnType<typeof vi.fn>;
  };
  container.register = vi.fn(async () => registration);
  container.getRegistration = vi.fn(async () => registration);

  vi.stubGlobal('Notification', notification);
  vi.stubGlobal('PushManager', function PushManager() {});
  Object.defineProperty(navigator, 'serviceWorker', { value: container, configurable: true });

  return {
    notification,
    pushManager,
    registration,
    container,
    created,
    get current() {
      return current;
    },
    uninstall(): void {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(navigator, 'serviceWorker');
    },
  };
}

export type PushEnv = ReturnType<typeof installPushEnv>;

/** A syntactically valid 65-byte uncompressed P-256 point, URL-safe base64. */
export const VAPID_KEY = Buffer.from(Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : (i * 37) % 256))).toString(
  'base64url',
);
