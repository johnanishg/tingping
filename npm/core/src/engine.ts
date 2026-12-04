import type { PushStorageAdapter } from './adapter.js';
import { BurstCollapser, type CollapseFormatter, type CollapsedMessage } from './collapse.js';
import { ApnsDriver, type ApnsConfig } from './drivers/apns.js';
import type { DriverResult, PushDriver } from './drivers/driver.js';
import { SocketRegistry, SocketSession, type SocketTransport } from './drivers/socket.js';
import { WebPushDriver, type VapidConfig } from './drivers/webpush.js';
import { TingPingError } from './errors.js';
import { PONG_FRAME, buildNotificationFrame, errorFrame, readyFrame } from './frames.js';
import { verifySignedRequest, type HeaderBag, type SecretResolver } from './hmac.js';
import { IdempotencyCache } from './idempotency.js';
import { InMemoryOfflineStore, type OfflineStore } from './offline-store.js';
import { buildDispatchBody, type SendInput } from './send-input.js';
import {
  CloseCode,
  PROTOCOL,
  type ClientIdentity,
  type DeviceRegistration,
  type DispatchRequest,
  type DispatchResponse,
  type DispatchTarget,
  type NotificationFrame,
} from './types.js';
import { newEventId, newMessageId } from './ulid.js';
import { parseClientFrame, parseJsonBody, validateDispatch, validateRegister, validateUnregister } from './validation.js';

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/** Default logger: warnings and errors to the console, nothing else. */
export const consoleLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: (message, meta) => console.warn(`[tingping] ${message}`, meta ?? ''),
  error: (message, meta) => console.error(`[tingping] ${message}`, meta ?? ''),
};

/** Observable engine events, e.g. for metrics. */
export interface TingPingEvents {
  accepted: { eventId: string; apiKey: string | null; duplicate: boolean };
  delivered: { messageId: string; token: string; channel: string };
  buffered: { messageId: string; token: string };
  acked: { messageId: string; token: string };
  pruned: { token: string; reason: string };
  connected: { userId: string; deviceId: string };
  disconnected: { userId: string; deviceId: string; code: number };
  error: { error: unknown; context: string };
}

export type TingPingEventName = keyof TingPingEvents;

export interface TingPingEngineOptions {
  /** Your database, through the five-method adapter. */
  storage: PushStorageAdapter;
  /** API key → HMAC secret map, or an async lookup. Required to accept `POST /dispatch`. */
  producerSecrets?: Record<string, string> | SecretResolver;
  /** Enables W3C Web Push. */
  vapid?: VapidConfig;
  /** Enables direct APNs delivery to iOS devices. */
  apns?: ApnsConfig;
  /** Extra push drivers (e.g. an Android wake-up relay). They take precedence over built-ins. */
  drivers?: PushDriver[];
  /** Store-and-forward buffer. Defaults to an in-memory store. */
  offlineStore?: OfflineStore;
  /** Custom merge for collapsed bursts. Default: the latest event wins. */
  collapseFormatter?: CollapseFormatter;
  logger?: Logger;
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Replay window for producer timestamps. Default 300 000 ms. */
  timestampToleranceMs?: number;
  /** Interval clients are told to PING at. Default 25 000 ms. */
  heartbeatIntervalMs?: number;
  /** Close sockets silent for this long with 4408. Default 60 000 ms. */
  heartbeatTimeoutMs?: number;
  /** Per-device cap of the default offline store. Default 500. */
  maxBufferedPerDevice?: number;
  /** Idempotency window for producer event ids. Default 24 h. */
  idempotencyWindowMs?: number;
  idempotencyMaxEntries?: number;
  /** How often expired buffered frames are purged. Default 60 000 ms. */
  purgeIntervalMs?: number;
}

/** Query parameters of a WebSocket handshake (PROTOCOL.md §6.1). */
export interface ConnectionParams {
  userId: string | null;
  deviceId: string | null;
}

export interface EngineStats {
  connectedDevices: number;
  sessions: number;
  pendingCollapseBuckets: number;
  bufferedFrames: number;
}

type Listener<K extends TingPingEventName> = (payload: TingPingEvents[K]) => void;

function toSecretResolver(secrets: TingPingEngineOptions['producerSecrets']): SecretResolver {
  if (secrets === undefined) return () => undefined;
  if (typeof secrets === 'function') return secrets;
  const table = secrets;
  return (apiKey) => {
    if (!Object.prototype.hasOwnProperty.call(table, apiKey)) return undefined;
    const secret = table[apiKey];
    return typeof secret === 'string' ? secret : undefined;
  };
}

/**
 * The tingping server engine: device registry, signed dispatch intake, burst
 * collapse, fan-out across WebSockets and push drivers, and store-and-forward.
 *
 * It is framework-neutral; `attachTingPing()` wires it to a Node HTTP server.
 */
export class TingPingEngine {
  readonly storage: PushStorageAdapter;
  readonly logger: Logger;
  private readonly now: () => number;
  private readonly resolveSecret: SecretResolver;
  private readonly offline: OfflineStore;
  private readonly sockets = new SocketRegistry();
  private readonly collapser: BurstCollapser;
  private readonly idempotency: IdempotencyCache;
  private readonly drivers: PushDriver[];
  private readonly vapidPublicKey: string | null;
  private readonly timestampToleranceMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly listeners = new Map<TingPingEventName, Set<(payload: never) => void>>();
  private readonly purgeTimer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(options: TingPingEngineOptions) {
    if (options.storage === undefined || options.storage === null) {
      throw new TypeError('TingPingEngine requires a storage adapter');
    }
    this.storage = options.storage;
    this.logger = options.logger ?? consoleLogger;
    this.now = options.now ?? Date.now;
    this.resolveSecret = toSecretResolver(options.producerSecrets);
    this.offline =
      options.offlineStore ??
      new InMemoryOfflineStore({ maxPerDevice: options.maxBufferedPerDevice ?? PROTOCOL.MAX_BUFFERED_PER_DEVICE });
    this.idempotency = new IdempotencyCache(
      options.idempotencyWindowMs ?? PROTOCOL.IDEMPOTENCY_WINDOW_MS,
      options.idempotencyMaxEntries ?? PROTOCOL.IDEMPOTENCY_MAX_ENTRIES,
    );
    this.timestampToleranceMs = options.timestampToleranceMs ?? PROTOCOL.TIMESTAMP_TOLERANCE_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? PROTOCOL.HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? PROTOCOL.HEARTBEAT_TIMEOUT_MS;

    this.drivers = [...(options.drivers ?? [])];
    this.vapidPublicKey = options.vapid?.publicKey ?? null;
    if (options.vapid !== undefined) this.drivers.push(new WebPushDriver({ vapid: options.vapid }));
    if (options.apns !== undefined) this.drivers.push(new ApnsDriver(options.apns, this.now));

    this.collapser = new BurstCollapser((message) => {
      this.track(this.deliver(message));
    }, options.collapseFormatter);

    this.purgeTimer = setInterval(() => {
      this.track(this.purgeExpired());
    }, options.purgeIntervalMs ?? 60_000);
    this.purgeTimer.unref?.();
  }

  // ------------------------------------------------------------------ events

  on<K extends TingPingEventName>(event: K, listener: Listener<K>): () => void {
    let set = this.listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as (payload: never) => void);
    return () => {
      set.delete(listener as (payload: never) => void);
    };
  }

  private emit<K extends TingPingEventName>(event: K, payload: TingPingEvents[K]): void {
    const set = this.listeners.get(event);
    if (set === undefined) return;
    for (const listener of [...set]) {
      try {
        (listener as Listener<K>)(payload);
      } catch (error) {
        this.logger.error(`listener for '${event}' threw`, { error: String(error) });
      }
    }
  }

  private reportError(error: unknown, context: string): void {
    this.logger.error(context, { error: error instanceof Error ? error.message : String(error) });
    this.emit('error', { error, context });
  }

  // ------------------------------------------------------------- devices

  /** Handles a `POST /devices/register` body. `identity` is null in unauthenticated mode. */
  async registerDevice(body: unknown, identity: ClientIdentity | null): Promise<DeviceRegistration> {
    this.assertOpen();
    const request = validateRegister(body);
    let tenantId = request.tenant_id;
    if (identity !== null) {
      if (identity.userId !== request.user_id) {
        throw new TingPingError(403, 'FORBIDDEN', 'user_id does not match the authenticated user');
      }
      const identityTenant = identity.tenantId ?? null;
      if (identityTenant !== null && tenantId !== null && identityTenant !== tenantId) {
        throw new TingPingError(403, 'FORBIDDEN', 'tenant_id does not match the authenticated tenant');
      }
      tenantId = tenantId ?? identityTenant;
    }
    const record: DeviceRegistration = {
      userId: request.user_id,
      tenantId,
      platform: request.platform,
      token: request.token,
      subscription: request.subscription,
      topics: request.topics,
      deviceMeta: request.device_meta,
      encryptionKey: request.encryption_key,
      updatedAt: this.now(),
    };
    await this.storage.saveDevice(record);
    // A token that changed owner must not keep the previous owner's sockets open.
    for (const session of this.sockets.sessionsFor(record.token)) {
      if (session.userId !== record.userId) session.close(CloseCode.FORBIDDEN, 'FORBIDDEN');
    }
    return record;
  }

  /** Handles a `POST /devices/unregister` body. */
  async unregisterDevice(body: unknown, identity: ClientIdentity | null): Promise<void> {
    this.assertOpen();
    const { token } = validateUnregister(body);
    if (identity !== null) {
      const owned = await this.storage.getDevicesByUserId(identity.userId);
      if (!owned.some((device) => device.token === token)) return;
    }
    await this.storage.removeDevice(token);
    await this.offline.clear(token);
    this.sockets.closeDevice(token, CloseCode.NORMAL, 'UNREGISTERED');
  }

  /** Public VAPID key for browser subscriptions, or null when Web Push is off. */
  getVapidPublicKey(): string | null {
    return this.vapidPublicKey;
  }

  // ------------------------------------------------------------ dispatch

  /**
   * Handles a signed `POST /dispatch`: verifies HMAC over the raw bytes, then
   * parses, validates and accepts the event (PROTOCOL.md §3.1).
   */
  async handleDispatchRequest(headers: HeaderBag, rawBody: Uint8Array): Promise<DispatchResponse> {
    this.assertOpen();
    if (rawBody.byteLength > PROTOCOL.MAX_BODY_BYTES) {
      throw new TingPingError(413, 'PAYLOAD_TOO_LARGE', `body exceeds ${PROTOCOL.MAX_BODY_BYTES} bytes`);
    }
    const { apiKey } = await verifySignedRequest({
      headers,
      rawBody,
      resolveSecret: this.resolveSecret,
      now: this.now(),
      toleranceMs: this.timestampToleranceMs,
    });
    return this.dispatch(parseJsonBody(rawBody), apiKey);
  }

  /**
   * Accepts an already-authenticated dispatch body (wire format). Use this from
   * trusted server-side code; producers go through `handleDispatchRequest`.
   */
  async dispatch(body: unknown, apiKey: string | null = null): Promise<DispatchResponse> {
    this.assertOpen();
    const request = validateDispatch(body);
    const duplicate = this.idempotency.checkAndRemember(`${apiKey ?? ''}\u0000${request.id}`, this.now());
    this.emit('accepted', { eventId: request.id, apiKey, duplicate });
    if (duplicate) {
      return { status: 'duplicate', event_id: request.id };
    }
    this.collapser.submit(request);
    return { status: 'accepted', event_id: request.id };
  }

  /** Sends a notification from trusted server-side code using the flat producer-style input. */
  async send(input: SendInput): Promise<DispatchResponse> {
    return this.dispatch(buildDispatchBody(input, () => newEventId(this.now())));
  }

  /** Resolves the audience of a target (PROTOCOL.md §7.1). */
  async resolveAudience(target: DispatchTarget): Promise<DeviceRegistration[]> {
    let candidates: DeviceRegistration[];
    if (target.user_id !== null) candidates = await this.storage.getDevicesByUserId(target.user_id);
    else if (target.tenant_id !== null) candidates = await this.storage.getDevicesByTenantId(target.tenant_id);
    else if (target.topic !== null) candidates = await this.storage.getDevicesByTopic(target.topic);
    else return [];
    const seen = new Set<string>();
    return candidates.filter((device) => {
      if (target.user_id !== null && device.userId !== target.user_id) return false;
      if (target.tenant_id !== null && device.tenantId !== target.tenant_id) return false;
      if (target.topic !== null && !device.topics.includes(target.topic)) return false;
      if (seen.has(device.token)) return false;
      seen.add(device.token);
      return true;
    });
  }

  private async deliver(message: CollapsedMessage): Promise<void> {
    const { dispatch, collapsedCount } = message;
    let devices: DeviceRegistration[];
    try {
      devices = await this.resolveAudience(dispatch.target);
    } catch (error) {
      this.reportError(error, `storage lookup failed for event ${dispatch.id}`);
      return;
    }
    if (devices.length === 0) {
      this.logger.debug('no devices matched', { eventId: dispatch.id });
      return;
    }
    const timestamp = this.now();
    const frame = buildNotificationFrame(dispatch, newMessageId(timestamp), timestamp, collapsedCount);
    await Promise.all(devices.map((device) => this.deliverToDevice(device, frame, dispatch)));
  }

  private async deliverToDevice(
    device: DeviceRegistration,
    frame: NotificationFrame,
    dispatch: DispatchRequest,
  ): Promise<void> {
    const { ttl_seconds: ttlSeconds, priority, collapse_key: collapseKey } = dispatch.options;
    const messageId = frame.message_id;
    const token = device.token;
    try {
      if (ttlSeconds > 0) {
        await this.offline.append(token, {
          messageId,
          frame,
          expiresAt: frame.timestamp + ttlSeconds * 1000,
          userId: device.userId,
        });
      }
      const sessions = this.sockets.sessionsFor(token).filter((s) => s.userId === device.userId);
      if (sessions.length > 0) {
        let sent = false;
        for (const session of sessions) sent = session.send(frame) || sent;
        if (sent) {
          this.emit('delivered', { messageId, token, channel: 'websocket' });
          return;
        }
      }
      const driver = this.drivers.find((candidate) => candidate.supports(device));
      if (driver === undefined) {
        if (ttlSeconds > 0) this.emit('buffered', { messageId, token });
        return;
      }
      let result: DriverResult;
      try {
        result = await driver.send(device, frame, { ttlSeconds, priority, collapseKey });
      } catch (error) {
        result = { status: 'failed', reason: 'driver threw', error };
      }
      switch (result.status) {
        case 'delivered':
          if (ttlSeconds > 0) await this.offline.remove(token, messageId);
          this.emit('delivered', { messageId, token, channel: driver.name });
          break;
        case 'wakeup':
          this.emit('delivered', { messageId, token, channel: `${driver.name}:wakeup` });
          if (ttlSeconds > 0) this.emit('buffered', { messageId, token });
          break;
        case 'gone':
          await this.storage.removeDevice(token);
          await this.offline.clear(token);
          this.emit('pruned', { token, reason: result.reason });
          break;
        case 'failed':
          this.logger.warn(`${driver.name} delivery failed`, { token, reason: result.reason });
          if (ttlSeconds > 0) this.emit('buffered', { messageId, token });
          break;
      }
    } catch (error) {
      this.reportError(error, `delivery to ${token} failed`);
    }
  }

  // ----------------------------------------------------------- websockets

  /**
   * Runs the WebSocket protocol on an accepted connection (PROTOCOL.md §6).
   * `identity` is the authenticated identity, or null in unauthenticated mode.
   * Returns the session, or null when the connection was rejected and closed.
   */
  async acceptConnection(
    transport: SocketTransport,
    params: ConnectionParams,
    identity: ClientIdentity | null,
  ): Promise<SocketSession | null> {
    if (this.closed) {
      transport.close(CloseCode.GOING_AWAY, 'GOING_AWAY');
      return null;
    }
    const { userId, deviceId } = params;
    if (!userId || !deviceId) {
      transport.close(CloseCode.BAD_REQUEST, 'BAD_REQUEST');
      return null;
    }
    if (identity !== null && identity.userId !== userId) {
      transport.close(CloseCode.FORBIDDEN, 'FORBIDDEN');
      return null;
    }
    let devices: DeviceRegistration[];
    try {
      devices = await this.storage.getDevicesByUserId(userId);
    } catch (error) {
      this.reportError(error, 'storage lookup failed during WebSocket handshake');
      transport.close(1011, 'INTERNAL_ERROR');
      return null;
    }
    if (!devices.some((device) => device.token === deviceId && device.userId === userId)) {
      transport.close(CloseCode.DEVICE_NOT_REGISTERED, 'DEVICE_NOT_REGISTERED');
      return null;
    }

    const session = new SocketSession(userId, deviceId, transport);
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    const armHeartbeat = (): void => {
      if (heartbeat !== undefined) clearTimeout(heartbeat);
      heartbeat = setTimeout(() => {
        session.close(CloseCode.HEARTBEAT_TIMEOUT, 'HEARTBEAT_TIMEOUT');
      }, this.heartbeatTimeoutMs);
    };
    armHeartbeat();
    this.sockets.add(session);

    transport.onClose((code) => {
      session.markClosed();
      if (heartbeat !== undefined) clearTimeout(heartbeat);
      this.sockets.remove(session);
      this.emit('disconnected', { userId, deviceId, code });
    });
    transport.onMessage((text) => {
      armHeartbeat();
      this.handleClientFrame(session, text);
    });

    if (!session.isOpen) return null;
    session.send(readyFrame(deviceId, this.heartbeatIntervalMs, this.now()));
    this.emit('connected', { userId, deviceId });
    try {
      for (const entry of await this.offline.list(deviceId, this.now())) {
        if (entry.userId !== undefined && entry.userId !== userId) {
          await this.offline.remove(deviceId, entry.messageId);
          continue;
        }
        session.send(entry.frame);
      }
    } catch (error) {
      this.reportError(error, `flushing buffered frames for ${deviceId} failed`);
    }
    return session;
  }

  private handleClientFrame(session: SocketSession, text: string | null): void {
    const parsed = parseClientFrame(text);
    if (!parsed.ok) {
      session.send(errorFrame('INVALID_FRAME', parsed.message));
      return;
    }
    if (parsed.frame.type === 'PING') {
      session.send(PONG_FRAME);
      return;
    }
    const messageId = parsed.frame.message_id;
    this.track(
      this.offline.remove(session.deviceId, messageId).then(
        (removed) => {
          if (removed) this.emit('acked', { messageId, token: session.deviceId });
        },
        (error: unknown) => this.reportError(error, 'ACK handling failed'),
      ),
    );
  }

  /** Whether a device currently has an open WebSocket session. */
  isConnected(token: string): boolean {
    return this.sockets.isConnected(token);
  }

  // ------------------------------------------------------------ lifecycle

  private track(promise: Promise<unknown>): void {
    const tracked = promise.catch((error: unknown) => this.reportError(error, 'background task failed'));
    this.inflight.add(tracked);
    void tracked.finally(() => this.inflight.delete(tracked));
  }

  /** Resolves once every in-flight delivery, ACK and purge has settled. */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  private async purgeExpired(): Promise<void> {
    const dropped = await this.offline.purgeExpired(this.now());
    if (dropped > 0) this.logger.debug('purged expired frames', { dropped });
  }

  async stats(): Promise<EngineStats> {
    return {
      connectedDevices: this.sockets.deviceCount,
      sessions: this.sockets.sessionCount,
      pendingCollapseBuckets: this.collapser.pendingBuckets,
      bufferedFrames: await this.offline.count(),
    };
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Flushes open collapse windows, waits for in-flight deliveries, closes every
   * socket with 1001 and releases driver connections.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    clearInterval(this.purgeTimer);
    this.collapser.flushAll();
    this.closed = true;
    await this.idle();
    this.sockets.closeAll(CloseCode.GOING_AWAY, 'GOING_AWAY');
    await Promise.all(this.drivers.map(async (driver) => driver.close?.()));
  }

  private assertOpen(): void {
    if (this.closed) throw new TingPingError(503, 'SHUTTING_DOWN', 'engine is shutting down');
  }
}
