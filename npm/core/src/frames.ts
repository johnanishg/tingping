import type {
  DispatchRequest,
  ErrorFrame,
  NotificationFrame,
  PongFrame,
  ReadyFrame,
} from './types.js';

/** Builds the canonical NOTIFICATION frame (PROTOCOL.md §6.2). */
export function buildNotificationFrame(
  dispatch: DispatchRequest,
  messageId: string,
  timestamp: number,
  collapsedCount: number,
): NotificationFrame {
  return {
    type: 'NOTIFICATION',
    message_id: messageId,
    event_id: dispatch.id,
    collapse_key: dispatch.options.collapse_key,
    collapsed_count: collapsedCount,
    notification:
      dispatch.notification === null
        ? null
        : {
            title: dispatch.notification.title,
            body: dispatch.notification.body,
            icon: dispatch.notification.icon,
            click_action: dispatch.notification.click_action,
          },
    data: dispatch.data,
    timestamp,
  };
}

export function readyFrame(deviceId: string, heartbeatIntervalMs: number, serverTime: number): ReadyFrame {
  return {
    type: 'READY',
    device_id: deviceId,
    heartbeat_interval_ms: heartbeatIntervalMs,
    server_time: serverTime,
  };
}

export const PONG_FRAME: PongFrame = { type: 'PONG' };

export function errorFrame(code: string, message: string): ErrorFrame {
  return { type: 'ERROR', code, message };
}

/** A frame as sent through a size-limited push transport. */
export type PushFrame = NotificationFrame & { truncated?: true };

export interface FittedPayload {
  /** The (possibly reduced) frame that was encoded. */
  frame: PushFrame;
  /** The encoded payload that fits the limit. */
  payload: string;
  /** 0 = untouched; 1–4 = truncation level applied (PROTOCOL.md §7.3). */
  level: number;
}

const TITLE_FALLBACK_CODE_POINTS = 64;

function truncateCodePoints(value: string, max: number): string {
  return Array.from(value).slice(0, max).join('');
}

/** Applies truncation level 1–4 to a frame (PROTOCOL.md §7.3). */
export function truncateFrame(frame: NotificationFrame, level: number): PushFrame {
  if (level <= 0) return frame;
  const reduced: PushFrame = { ...frame, data: {}, truncated: true };
  if (reduced.notification !== null && level >= 2) {
    const n = { ...reduced.notification, body: '' };
    if (level >= 3) {
      n.icon = null;
      n.click_action = null;
    }
    if (level >= 4) {
      n.title = truncateCodePoints(n.title, TITLE_FALLBACK_CODE_POINTS);
    }
    reduced.notification = n;
  }
  return reduced;
}

/**
 * Encodes a frame for a push transport, progressively truncating it until the
 * encoded payload is at most `limitBytes` of UTF-8 (PROTOCOL.md §7.3):
 *
 *   level 1: data → {}           level 3: icon, click_action → null
 *   level 2: notification.body → ""   level 4: title → first 64 code points
 */
export function fitPayload(
  frame: NotificationFrame,
  encode: (frame: PushFrame) => string,
  limitBytes: number,
): FittedPayload {
  let last: FittedPayload | undefined;
  for (let level = 0; level <= 4; level += 1) {
    const candidate = truncateFrame(frame, level);
    const payload = encode(candidate);
    last = { frame: candidate, payload, level };
    if (Buffer.byteLength(payload, 'utf8') <= limitBytes) return last;
  }
  // Level 4 always fits real payloads (title ≤ 64 code points); return it regardless.
  return last as FittedPayload;
}
