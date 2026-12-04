/**
 * Wire protocol types for tingping v1. See PROTOCOL.md at the repository root.
 *
 * Objects that travel over the wire keep their snake_case field names. Objects
 * that only live inside the host process (the storage record, options) use
 * idiomatic camelCase.
 */

export type Platform = 'web' | 'ios' | 'android';
export const PLATFORMS: readonly Platform[] = ['web', 'ios', 'android'];

export type Priority = 'high' | 'normal';

/** W3C PushSubscription keys as produced by `PushSubscription.toJSON()`. */
export interface WebPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Normalized body of `POST /devices/register` (PROTOCOL.md §4.1). */
export interface RegisterRequest {
  user_id: string;
  tenant_id: string | null;
  platform: Platform;
  token: string;
  subscription: WebPushSubscription | null;
  topics: string[];
  device_meta: Record<string, unknown>;
  encryption_key: string | null;
}

/** Normalized body of `POST /devices/unregister` (PROTOCOL.md §4.2). */
export interface UnregisterRequest {
  token: string;
}

/**
 * The record a {@link PushStorageAdapter} persists (PROTOCOL.md §5).
 */
export interface DeviceRegistration {
  userId: string;
  tenantId: string | null;
  platform: Platform;
  token: string;
  subscription: WebPushSubscription | null;
  topics: string[];
  deviceMeta: Record<string, unknown>;
  encryptionKey: string | null;
  /** Epoch milliseconds of the last registration. */
  updatedAt: number;
}

export interface DispatchTarget {
  user_id: string | null;
  tenant_id: string | null;
  topic: string | null;
}

/** The visible part of a notification. */
export interface NotificationPayload {
  title: string;
  body: string;
  icon: string | null;
  click_action: string | null;
}

export interface DispatchOptions {
  collapse_key: string | null;
  collapse_window_ms: number;
  ttl_seconds: number;
  priority: Priority;
}

/** Normalized body of `POST /dispatch` (PROTOCOL.md §4.3). */
export interface DispatchRequest {
  id: string;
  target: DispatchTarget;
  notification: NotificationPayload | null;
  data: Record<string, unknown>;
  options: DispatchOptions;
}

export interface DispatchResponse {
  status: 'accepted' | 'duplicate';
  event_id: string;
}

/** Server → client NOTIFICATION frame (PROTOCOL.md §6.2). */
export interface NotificationFrame {
  type: 'NOTIFICATION';
  message_id: string;
  event_id: string;
  collapse_key: string | null;
  collapsed_count: number;
  notification: NotificationPayload | null;
  data: Record<string, unknown>;
  timestamp: number;
}

export interface ReadyFrame {
  type: 'READY';
  device_id: string;
  heartbeat_interval_ms: number;
  server_time: number;
}

export interface PongFrame {
  type: 'PONG';
}

export interface ErrorFrame {
  type: 'ERROR';
  code: string;
  message: string;
}

export type ServerFrame = NotificationFrame | ReadyFrame | PongFrame | ErrorFrame;

export interface PingFrame {
  type: 'PING';
}

export interface AckFrame {
  type: 'ACK';
  message_id: string;
}

export type ClientFrame = PingFrame | AckFrame;

/** Identity returned by the host's `authenticate` hook (PROTOCOL.md §3.2). */
export interface ClientIdentity {
  userId: string;
  tenantId?: string | null;
}

export type ErrorCode =
  | 'INVALID_JSON'
  | 'VALIDATION_ERROR'
  | 'MISSING_AUTH_HEADERS'
  | 'INVALID_TIMESTAMP'
  | 'TIMESTAMP_OUT_OF_WINDOW'
  | 'UNKNOWN_API_KEY'
  | 'INVALID_SIGNATURE'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'NOT_CONFIGURED'
  | 'METHOD_NOT_ALLOWED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UPGRADE_REQUIRED'
  | 'INTERNAL_ERROR'
  | 'SHUTTING_DOWN';

export interface ErrorEnvelope {
  error: { code: ErrorCode; message: string };
}

/** WebSocket application close codes (PROTOCOL.md §6.1). */
export const CloseCode = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  BAD_REQUEST: 4400,
  UNAUTHENTICATED: 4401,
  FORBIDDEN: 4403,
  DEVICE_NOT_REGISTERED: 4404,
  HEARTBEAT_TIMEOUT: 4408,
} as const;

/** Protocol constants shared by every implementation. */
export const PROTOCOL = {
  MAX_BODY_BYTES: 65_536,
  TIMESTAMP_TOLERANCE_MS: 300_000,
  HEARTBEAT_INTERVAL_MS: 25_000,
  HEARTBEAT_TIMEOUT_MS: 60_000,
  DEFAULT_TTL_SECONDS: 86_400,
  MAX_TTL_SECONDS: 2_419_200,
  DEFAULT_COLLAPSE_WINDOW_MS: 3_000,
  MAX_COLLAPSE_WINDOW_MS: 60_000,
  MAX_BUFFERED_PER_DEVICE: 500,
  PUSH_PAYLOAD_LIMIT_BYTES: 3_800,
  IDEMPOTENCY_WINDOW_MS: 24 * 60 * 60 * 1000,
  IDEMPOTENCY_MAX_ENTRIES: 100_000,
} as const;
