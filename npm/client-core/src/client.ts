import { CLIENT_BACKOFF, backoffDelay, type BackoffConfig } from './backoff.js';
import { RecentIds } from './dedupe.js';
import {
  CloseCode,
  type ConnectionStatus,
  type NotificationFrame,
  type Platform,
  type ReadyFrame,
  type ServerFrame,
  type WebPushSubscriptionJSON,
} from './types.js';

/** The subset of the WebSocket API the client needs (browser and React Native both fit). */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** React Native accepts a third `{ headers }` argument; browsers take two. */
export type WebSocketFactory = (url: string, headers?: Record<string, string>) => WebSocketLike;

export type AuthTokenSource =
  | string
  | null
  | undefined
  | (() => string | null | undefined | Promise<string | null | undefined>);

export interface TingPingClientOptions {
  /** Base URL of the tingping endpoints, e.g. `https://api.example.com/tingping`. */
  serverUrl: string;
  userId: string;
  tenantId?: string | null;
  /** Stable device identifier; registered as the device `token` and used as `device_id`. */
  deviceId: string;
  platform: Platform;
  /** Bearer token for your auth, or a function returning a fresh one. */
  authToken?: AuthTokenSource;
  topics?: string[];
  deviceMeta?: Record<string, unknown>;
  subscription?: WebPushSubscriptionJSON | null;
  encryptionKey?: string | null;
  /** Also send `Authorization` on the WebSocket handshake (React Native only). */
  sendAuthHeaderOnSocket?: boolean;
  /** WebSocket factory. Default: the global `WebSocket`. */
  createWebSocket?: WebSocketFactory;
  /** HTTP client. Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** Fallback PING interval until the server's READY frame says otherwise. Default 25 000 ms. */
  heartbeatIntervalMs?: number;
  /** Close and reconnect when no frame arrives this long after a PING or the handshake. Default 10 000 ms. */
  pongTimeoutMs?: number;
  backoff?: Partial<BackoffConfig>;
  random?: () => number;
  /** How many message ids to remember for de-duplication. Default 500. */
  dedupeCapacity?: number;
}

export interface TingPingClientEvents {
  notification: NotificationFrame;
  status: ConnectionStatus;
  ready: ReadyFrame;
  error: TingPingClientError;
}

export class TingPingClientError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'TingPingClientError';
  }
}

type Listener<K extends keyof TingPingClientEvents> = (payload: TingPingClientEvents[K]) => void;

const OPEN = 1;

function defaultWebSocketFactory(url: string, headers?: Record<string, string>): WebSocketLike {
  const Ctor = (globalThis as unknown as { WebSocket?: new (...args: unknown[]) => WebSocketLike }).WebSocket;
  if (Ctor === undefined) throw new Error('no global WebSocket; pass createWebSocket');
  return headers === undefined ? new Ctor(url) : new Ctor(url, undefined, { headers });
}

function trimSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

/** Converts the HTTP base URL to the WebSocket URL of `/ws`. */
export function webSocketUrl(serverUrl: string, params: Record<string, string>): string {
  const base = trimSlash(serverUrl).replace(/^http(s?):\/\//i, (_m, s: string) => `ws${s}://`);
  const query = new URLSearchParams(params).toString();
  return `${base}/ws?${query}`;
}

/**
 * Framework-free tingping client: registers the device, keeps one WebSocket open
 * with heartbeats and jittered reconnects, ACKs and de-duplicates notifications.
 */
export class TingPingClient {
  private readonly options: TingPingClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly createWebSocket: WebSocketFactory;
  private readonly backoff: BackoffConfig;
  private readonly random: () => number;
  private readonly recent: RecentIds;
  private readonly listeners = new Map<keyof TingPingClientEvents, Set<(payload: never) => void>>();
  private socket: WebSocketLike | null = null;
  private currentStatus: ConnectionStatus = 'idle';
  private wantConnected = false;
  private attempt = 0;
  private heartbeatMs: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private pongTimer: ReturnType<typeof setTimeout> | undefined;
  private reregistered = false;
  private subscription: WebPushSubscriptionJSON | null;
  private connectSeq = 0;

  constructor(options: TingPingClientOptions) {
    if (!options.serverUrl || !options.userId || !options.deviceId) {
      throw new TypeError('serverUrl, userId and deviceId are required');
    }
    this.options = { ...options };
    const fetchImpl = options.fetch ?? (globalThis.fetch?.bind(globalThis) as typeof fetch | undefined);
    if (fetchImpl === undefined) throw new TypeError('no fetch implementation available');
    this.fetchImpl = fetchImpl;
    this.createWebSocket = options.createWebSocket ?? defaultWebSocketFactory;
    this.backoff = { ...CLIENT_BACKOFF, ...options.backoff };
    this.random = options.random ?? Math.random;
    this.recent = new RecentIds(options.dedupeCapacity ?? 500);
    this.heartbeatMs = options.heartbeatIntervalMs ?? 25_000;
    this.subscription = options.subscription ?? null;
  }

  get status(): ConnectionStatus {
    return this.currentStatus;
  }

  get deviceId(): string {
    return this.options.deviceId;
  }

  on<K extends keyof TingPingClientEvents>(event: K, listener: Listener<K>): () => void {
    let set = this.listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as (payload: never) => void);
    return () => set.delete(listener as (payload: never) => void);
  }

  private emit<K extends keyof TingPingClientEvents>(event: K, payload: TingPingClientEvents[K]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      try {
        (listener as Listener<K>)(payload);
      } catch {
        // Listener errors must never break the connection state machine.
      }
    }
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.currentStatus === status) return;
    this.currentStatus = status;
    this.emit('status', status);
  }

  private async authHeader(): Promise<Record<string, string>> {
    const source = this.options.authToken;
    const token = typeof source === 'function' ? await source() : source;
    return token ? { authorization: `Bearer ${token}` } : {};
  }

  private async post(path: string, body: unknown): Promise<void> {
    const response = await this.fetchImpl(`${trimSlash(this.options.serverUrl)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await this.authHeader()) },
      body: JSON.stringify(body),
    });
    if (response.ok) return;
    let code = 'HTTP_ERROR';
    let message = `${path} failed with HTTP ${response.status}`;
    try {
      const parsed = (await response.json()) as { error?: { code?: string; message?: string } };
      if (parsed.error?.code) code = parsed.error.code;
      if (parsed.error?.message) message = parsed.error.message;
    } catch {
      // Not a tingping error envelope.
    }
    throw new TingPingClientError(message, code, response.status);
  }

  /** Registers (upserts) this device with the server (PROTOCOL.md §4.1). */
  async register(): Promise<void> {
    try {
      await this.post('/devices/register', {
        user_id: this.options.userId,
        tenant_id: this.options.tenantId ?? null,
        platform: this.options.platform,
        token: this.options.deviceId,
        subscription: this.subscription,
        topics: this.options.topics ?? [],
        device_meta: this.options.deviceMeta ?? {},
        encryption_key: this.options.encryptionKey ?? null,
      });
    } catch (error) {
      const failure =
        error instanceof TingPingClientError
          ? error
          : new TingPingClientError(error instanceof Error ? error.message : String(error), 'NETWORK_ERROR');
      if (failure.status === 401 || failure.status === 403) {
        this.wantConnected = false;
        this.setStatus('unauthorized');
      }
      this.emit('error', failure);
      throw failure;
    }
  }

  /** Removes this device from the server and disconnects (e.g. on logout). */
  async unregister(): Promise<void> {
    this.disconnect();
    await this.post('/devices/unregister', { token: this.options.deviceId });
  }

  /** Sets the Web Push subscription sent by the next `register()` without registering now. */
  setSubscription(subscription: WebPushSubscriptionJSON | null): void {
    this.subscription = subscription;
  }

  /** Replaces the Web Push subscription and re-registers. */
  async updateSubscription(subscription: WebPushSubscriptionJSON | null): Promise<void> {
    this.subscription = subscription;
    await this.register();
  }

  /** Registers, then connects. Registration failures (other than auth) still leave the socket trying. */
  async start(): Promise<void> {
    this.wantConnected = true;
    this.setStatus('registering');
    try {
      await this.register();
    } catch {
      // Auth failures stop here (status 'unauthorized'); anything else still connects,
      // and a 4404 from the server triggers another registration attempt.
    }
    if (this.wantConnected) this.connect();
  }

  /** Opens the WebSocket and keeps it open until `disconnect()`. */
  connect(): void {
    this.wantConnected = true;
    if (this.socket !== null || this.reconnectTimer !== undefined) return;
    void this.open();
  }

  /** Reconnects immediately if the socket is down (network came back, app foregrounded). */
  reconnectNow(): void {
    if (!this.wantConnected) return;
    if (this.socket !== null && this.socket.readyState === OPEN) return;
    this.clearReconnect();
    this.attempt = 0;
    if (this.socket === null) void this.open();
  }

  /** Closes the socket and stops reconnecting. */
  disconnect(): void {
    this.wantConnected = false;
    this.clearReconnect();
    this.stopHeartbeat();
    const socket = this.socket;
    this.socket = null;
    this.connectSeq += 1;
    if (socket !== null) {
      socket.onclose = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onopen = null;
      try {
        socket.close(CloseCode.NORMAL, 'client disconnect');
      } catch {
        // Already closed.
      }
    }
    this.setStatus('closed');
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private stopHeartbeat(): void {
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer);
    if (this.pongTimer !== undefined) clearTimeout(this.pongTimer);
    this.pingTimer = undefined;
    this.pongTimer = undefined;
  }

  private armPongTimer(): void {
    if (this.pongTimer !== undefined) clearTimeout(this.pongTimer);
    this.pongTimer = setTimeout(() => {
      this.pongTimer = undefined;
      // The server stopped answering: abandon this socket and reconnect.
      const socket = this.socket;
      if (socket !== null) {
        this.handleClose(socket, CloseCode.CLIENT_TIMEOUT);
        try {
          socket.close(CloseCode.CLIENT_TIMEOUT, 'no response');
        } catch {
          // Ignore.
        }
      }
    }, this.options.pongTimeoutMs ?? 10_000);
  }

  private async open(): Promise<void> {
    const seq = ++this.connectSeq;
    this.setStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    const auth = await this.authHeader();
    if (seq !== this.connectSeq || !this.wantConnected) return;
    const params: Record<string, string> = { user_id: this.options.userId, device_id: this.options.deviceId };
    const bearer = auth['authorization']?.slice('Bearer '.length);
    if (bearer !== undefined) params['access_token'] = bearer;
    const url = webSocketUrl(this.options.serverUrl, params);
    let socket: WebSocketLike;
    try {
      socket = this.createWebSocket(url, this.options.sendAuthHeaderOnSocket === true && bearer !== undefined ? auth : undefined);
    } catch (error) {
      this.emit('error', new TingPingClientError(error instanceof Error ? error.message : String(error), 'SOCKET_ERROR'));
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      // Wait for READY; if it never comes, treat the socket as dead.
      this.armPongTimer();
    };
    socket.onmessage = (event) => this.handleMessage(socket, event.data);
    socket.onerror = () => undefined;
    socket.onclose = (event) => this.handleClose(socket, event.code);
  }

  private handleMessage(socket: WebSocketLike, data: unknown): void {
    if (socket !== this.socket) return;
    if (this.pongTimer !== undefined && this.pingTimer !== undefined) {
      clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
    }
    let frame: ServerFrame;
    try {
      frame = JSON.parse(typeof data === 'string' ? data : String(data)) as ServerFrame;
    } catch {
      return;
    }
    switch (frame.type) {
      case 'READY':
        if (this.pongTimer !== undefined) clearTimeout(this.pongTimer);
        this.pongTimer = undefined;
        this.attempt = 0;
        this.reregistered = false;
        if (Number.isFinite(frame.heartbeat_interval_ms) && frame.heartbeat_interval_ms > 0) {
          this.heartbeatMs = frame.heartbeat_interval_ms;
        }
        this.startHeartbeat(socket);
        this.setStatus('open');
        this.emit('ready', frame);
        break;
      case 'NOTIFICATION':
        this.sendFrame(socket, { type: 'ACK', message_id: frame.message_id });
        if (!this.recent.seen(frame.message_id)) this.emit('notification', frame);
        break;
      case 'ERROR':
        this.emit('error', new TingPingClientError(frame.message, frame.code));
        break;
      case 'PONG':
        break;
    }
  }

  private sendFrame(socket: WebSocketLike, frame: unknown): void {
    if (socket.readyState !== OPEN) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      // The close handler will reconnect.
    }
  }

  private startHeartbeat(socket: WebSocketLike): void {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      if (socket !== this.socket) return;
      this.sendFrame(socket, { type: 'PING' });
      // Keep the earliest deadline: an unanswered PING must not be postponed by the next one.
      if (this.pongTimer === undefined) this.armPongTimer();
    }, this.heartbeatMs);
  }

  private handleClose(socket: WebSocketLike, code: number): void {
    if (socket !== this.socket) return;
    this.socket = null;
    socket.onclose = null;
    socket.onmessage = null;
    this.stopHeartbeat();
    if (!this.wantConnected) {
      this.setStatus('closed');
      return;
    }
    if (code === CloseCode.UNAUTHENTICATED || code === CloseCode.FORBIDDEN) {
      this.wantConnected = false;
      this.setStatus('unauthorized');
      this.emit('error', new TingPingClientError('the server rejected the credentials', code === 4401 ? 'UNAUTHENTICATED' : 'FORBIDDEN'));
      return;
    }
    if (code === CloseCode.BAD_REQUEST) {
      this.wantConnected = false;
      this.setStatus('closed');
      this.emit('error', new TingPingClientError('the server rejected the handshake', 'BAD_REQUEST'));
      return;
    }
    if (code === CloseCode.DEVICE_NOT_REGISTERED) {
      if (this.reregistered) {
        this.wantConnected = false;
        this.setStatus('closed');
        this.emit('error', new TingPingClientError('device is not registered', 'DEVICE_NOT_REGISTERED'));
        return;
      }
      this.reregistered = true;
      this.setStatus('reconnecting');
      this.register().then(
        () => {
          if (this.wantConnected && this.socket === null) void this.open();
        },
        () => this.scheduleReconnect(),
      );
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.wantConnected) return;
    this.attempt += 1;
    const delay = backoffDelay(this.attempt, this.backoff, this.random());
    this.setStatus('reconnecting');
    this.clearReconnect();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.wantConnected && this.socket === null) void this.open();
    }, delay);
  }
}
