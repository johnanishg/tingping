import type { NotificationFrame, WebSocketLike } from '@tingping/client-core';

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

/** A controllable in-memory WebSocket that records the RN-style handshake headers. */
export class FakeSocket implements WebSocketLike {
  static instances: FakeSocket[] = [];
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: { type: string; [key: string]: unknown }[] = [];
  closed = false;

  constructor(
    readonly url: string,
    readonly headers?: Record<string, string>,
  ) {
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
  headers: Record<string, string>;
  body: unknown;
}

export function recordingFetch(routes: Record<string, () => Response> = {}): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null;
    requests.push({ url, headers, body });
    const path = new URL(url).pathname;
    for (const [suffix, respond] of Object.entries(routes)) if (path.endsWith(suffix)) return respond();
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch: impl as typeof fetch, requests };
}

export function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: async (key: string) => map.get(key) ?? null,
    setItem: async (key: string, value: string) => void map.set(key, value),
  };
}

export const APNS_TOKEN = '740f4707bebcf74f9b7c25d48e3358945f6aa01da5ddb387462c7eaf61bb78ad';
