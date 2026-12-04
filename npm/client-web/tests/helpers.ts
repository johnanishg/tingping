import type { NotificationFrame, WebSocketLike } from '@tingping/client-core';
import type { SwClientLike, SwScopeLike } from '../src/sw-handlers.js';

export function frame(overrides: Partial<NotificationFrame> = {}): NotificationFrame {
  return {
    type: 'NOTIFICATION',
    message_id: 'msg_01HZX0000000000000000000AA',
    event_id: 'evt_01HZX0000000000000000000AA',
    collapse_key: null,
    collapsed_count: 1,
    notification: { title: 'Hello', body: 'World', icon: null, click_action: null },
    data: {},
    timestamp: 1_735_689_600_000,
    ...overrides,
  };
}

export class FakeWindowClient implements SwClientLike {
  readonly messages: unknown[] = [];
  focusCalls = 0;
  constructor(
    public url: string,
    public focused = false,
    public visibilityState = 'hidden',
  ) {}
  postMessage(message: unknown): void {
    this.messages.push(message);
  }
  async focus(): Promise<unknown> {
    this.focusCalls += 1;
    return this;
  }
}

export class FakeSwScope implements SwScopeLike {
  readonly shown: { title: string; options?: Record<string, unknown> }[] = [];
  readonly opened: string[] = [];
  windows: FakeWindowClient[] = [];
  location = { origin: 'https://app.example.com' };
  registration = {
    showNotification: async (title: string, options?: Record<string, unknown>): Promise<void> => {
      this.shown.push({ title, options });
    },
  };
  clients = {
    matchAll: async (): Promise<readonly SwClientLike[]> => this.windows,
    openWindow: async (url: string): Promise<unknown> => {
      this.opened.push(url);
      return null;
    },
  };
}

/** A controllable in-memory WebSocket. */
export class FakeSocket implements WebSocketLike {
  static instances: FakeSocket[] = [];
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: { type: string; [key: string]: unknown }[] = [];
  closed = false;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }

  static reset(): void {
    FakeSocket.instances = [];
  }

  static get last(): FakeSocket {
    const socket = FakeSocket.instances.at(-1);
    if (socket === undefined) throw new Error('no socket was created');
    return socket;
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as { type: string });
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  serverReady(): void {
    this.readyState = 1;
    this.onopen?.({});
    this.serverSend({ type: 'READY', device_id: 'dev', heartbeat_interval_ms: 25_000, server_time: 0 });
  }

  serverSend(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }

  serverClose(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code, reason: '' });
  }
}

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch stub that records requests and answers from a route table. */
export function recordingFetch(
  routes: Record<string, () => Response> = {},
): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null;
    requests.push({ url, method: init?.method ?? 'GET', headers, body });
    const path = new URL(url).pathname;
    for (const [suffix, respond] of Object.entries(routes)) {
      if (path.endsWith(suffix)) return respond();
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch: impl as typeof fetch, requests };
}
