/** Client-side view of the tingping wire protocol (PROTOCOL.md §6). */

export type Platform = 'web' | 'ios' | 'android';

export interface NotificationPayload {
  title: string;
  body: string;
  icon: string | null;
  click_action: string | null;
}

export interface NotificationFrame {
  type: 'NOTIFICATION';
  message_id: string;
  event_id: string;
  collapse_key: string | null;
  collapsed_count: number;
  notification: NotificationPayload | null;
  data: Record<string, unknown>;
  timestamp: number;
  /** Present on payloads that were reduced to fit a push transport. */
  truncated?: true;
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

/** `PushSubscription.toJSON()` shape. */
export interface WebPushSubscriptionJSON {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  expirationTime?: number | null;
}

/** Connection lifecycle states exposed to applications. */
export type ConnectionStatus =
  | 'idle'
  | 'registering'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'unauthorized'
  | 'closed';

/** WebSocket close codes used by the server (PROTOCOL.md §6.1). */
export const CloseCode = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  BAD_REQUEST: 4400,
  UNAUTHENTICATED: 4401,
  FORBIDDEN: 4403,
  DEVICE_NOT_REGISTERED: 4404,
  HEARTBEAT_TIMEOUT: 4408,
  /** Used by the client itself when it abandons a socket that stopped answering. */
  CLIENT_TIMEOUT: 4000,
} as const;
