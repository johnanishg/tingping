import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import {
  attachTingPing,
  computeSignature,
  InMemoryStorageAdapter,
  TingPingEngine,
  type AttachOptions,
  type DeviceRegistration,
  type ServerFrame,
  type SocketTransport,
  type TingPingEngineOptions,
} from '../src/index.js';

export const SECRET = 'test_secret';
export const API_KEY = 'tp_test_key';

export function device(overrides: Partial<DeviceRegistration> = {}): DeviceRegistration {
  return {
    userId: 'usr_1',
    tenantId: 'comp_1',
    platform: 'android',
    token: 'dev_1',
    subscription: null,
    topics: [],
    deviceMeta: {},
    encryptionKey: null,
    updatedAt: 0,
    ...overrides,
  };
}

/** In-process transport that records frames and lets tests push client frames. */
export class FakeTransport implements SocketTransport {
  readonly sent: ServerFrame[] = [];
  closed: { code: number; reason: string } | null = null;
  private messageListener: ((text: string | null) => void) | undefined;
  private closeListener: ((code: number) => void) | undefined;

  send(text: string): void {
    if (this.closed !== null) throw new Error('send on closed transport');
    this.sent.push(JSON.parse(text) as ServerFrame);
  }

  close(code: number, reason: string): void {
    if (this.closed !== null) return;
    this.closed = { code, reason };
    this.closeListener?.(code);
  }

  onMessage(listener: (text: string | null) => void): void {
    this.messageListener = listener;
  }

  onClose(listener: (code: number) => void): void {
    if (this.closed !== null) listener(this.closed.code);
    else this.closeListener = listener;
  }

  /** Simulates the client sending a frame. */
  receive(frame: unknown): void {
    this.messageListener?.(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  /** Simulates the network dropping the connection. */
  drop(code = 1006): void {
    if (this.closed !== null) return;
    this.closed = { code, reason: '' };
    this.closeListener?.(code);
  }

  ofType<T extends ServerFrame['type']>(type: T): Extract<ServerFrame, { type: T }>[] {
    return this.sent.filter((f) => f.type === type) as Extract<ServerFrame, { type: T }>[];
  }
}

export interface TestServer {
  engine: TingPingEngine;
  storage: InMemoryStorageAdapter;
  server: Server;
  baseUrl: string;
  wsUrl: string;
  close(): Promise<void>;
}

export async function startServer(
  engineOptions: Partial<TingPingEngineOptions> = {},
  attachOptions: Partial<AttachOptions> = {},
  server: Server = createServer(),
): Promise<TestServer> {
  const storage = (engineOptions.storage as InMemoryStorageAdapter | undefined) ?? new InMemoryStorageAdapter();
  const engine = new TingPingEngine({
    producerSecrets: { [API_KEY]: SECRET },
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    ...engineOptions,
    storage,
  });
  const attachment = attachTingPing({ httpServer: server, engine, ...attachOptions });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = attachOptions.basePath ?? '/tingping';
  return {
    engine,
    storage,
    server,
    baseUrl: `http://127.0.0.1:${port}${base}`,
    wsUrl: `ws://127.0.0.1:${port}${base}/ws`,
    async close() {
      await engine.close();
      await attachment.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function signedDispatch(
  baseUrl: string,
  body: unknown,
  options: { apiKey?: string; secret?: string; timestamp?: number } = {},
): Promise<Response> {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const timestamp = String(options.timestamp ?? Date.now());
  return fetch(`${baseUrl}/dispatch`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': options.apiKey ?? API_KEY,
      'x-timestamp': timestamp,
      'x-signature': computeSignature(options.secret ?? SECRET, timestamp, raw),
    },
    body: raw,
  });
}

export async function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** A WebSocket test client that queues frames and the close event. */
export class TestSocket {
  readonly frames: any[] = [];
  closeInfo: { code: number; reason: string } | null = null;
  private waiters: Array<() => void> = [];

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      this.frames.push(JSON.parse(data.toString()));
      this.wake();
    });
    ws.on('close', (code, reason) => {
      this.closeInfo = { code, reason: reason.toString() };
      this.wake();
    });
  }

  static open(url: string, headers: Record<string, string> = {}): Promise<TestSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      const socket = new TestSocket(ws);
      ws.once('open', () => resolve(socket));
      ws.once('error', reject);
    });
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  private async until<T>(check: () => T | undefined, timeoutMs: number, what: string): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = check();
      if (value !== undefined) return value;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(this.frames)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** Waits for the n-th (1-based) frame of a type. */
  next(type: string, nth = 1, timeoutMs = 3000): Promise<any> {
    return this.until(() => this.frames.filter((f) => f.type === type)[nth - 1], timeoutMs, `${type} #${nth}`);
  }

  closed(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    return this.until(() => this.closeInfo ?? undefined, timeoutMs, 'close');
  }

  send(frame: unknown): void {
    this.ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  close(): void {
    this.ws.close();
  }
}
