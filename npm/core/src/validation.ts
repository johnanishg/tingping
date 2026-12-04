import { TingPingError, validationError } from './errors.js';
import {
  PLATFORMS,
  PROTOCOL,
  type ClientFrame,
  type DispatchOptions,
  type DispatchRequest,
  type DispatchTarget,
  type NotificationPayload,
  type Platform,
  type Priority,
  type RegisterRequest,
  type UnregisterRequest,
  type WebPushSubscription,
} from './types.js';

/**
 * Validation and normalization for every protocol body. The rules mirror
 * PROTOCOL.md §4 exactly and are exercised by tests/contract/*_validation.json,
 * which the Python implementation runs too.
 */

type JsonObject = Record<string, unknown>;

export function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Length of a string in Unicode code points (PROTOCOL.md §1). */
export function codePointLength(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    // A high surrogate followed by a low surrogate is one code point.
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

function isAbsent(value: unknown): value is null | undefined {
  return value === undefined || value === null;
}

function checkString(value: unknown, path: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    throw validationError(`${path} must be a string`);
  }
  const length = codePointLength(value);
  if (length < min) {
    throw validationError(
      min === 1 ? `${path} must not be empty` : `${path} must be at least ${min} characters`,
    );
  }
  if (length > max) {
    throw validationError(`${path} must be at most ${max} characters`);
  }
  return value;
}

function requiredString(obj: JsonObject, key: string, path: string, min: number, max: number): string {
  const value = obj[key];
  if (isAbsent(value)) {
    throw validationError(`${path} is required`);
  }
  return checkString(value, path, min, max);
}

function optionalString(
  obj: JsonObject,
  key: string,
  path: string,
  min: number,
  max: number,
): string | null {
  const value = obj[key];
  if (isAbsent(value)) return null;
  return checkString(value, path, min, max);
}

function optionalInteger(
  obj: JsonObject,
  key: string,
  path: string,
  min: number,
  max: number,
): number | null {
  const value = obj[key];
  if (isAbsent(value)) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw validationError(`${path} must be an integer`);
  }
  if (value < min || value > max) {
    throw validationError(`${path} must be between ${min} and ${max}`);
  }
  return value;
}

function optionalObject(obj: JsonObject, key: string, path: string): JsonObject | null {
  const value = obj[key];
  if (isAbsent(value)) return null;
  if (!isPlainObject(value)) {
    throw validationError(`${path} must be an object`);
  }
  return value;
}

function requireBodyObject(input: unknown): JsonObject {
  if (!isPlainObject(input)) {
    throw validationError('body must be a JSON object');
  }
  return input;
}

const ENCRYPTION_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
const MAX_TOPICS = 100;

export function validateRegister(input: unknown): RegisterRequest {
  const body = requireBodyObject(input);
  const userId = requiredString(body, 'user_id', 'user_id', 1, 256);
  const tenantId = optionalString(body, 'tenant_id', 'tenant_id', 1, 256);

  const platform = body['platform'];
  if (typeof platform !== 'string' || !PLATFORMS.includes(platform as Platform)) {
    throw validationError(`platform must be one of ${PLATFORMS.join(', ')}`);
  }

  const token = requiredString(body, 'token', 'token', 1, 4096);

  let subscription: WebPushSubscription | null = null;
  const rawSubscription = optionalObject(body, 'subscription', 'subscription');
  if (rawSubscription !== null) {
    if (platform !== 'web') {
      throw validationError("subscription is only valid for platform 'web'");
    }
    const endpoint = requiredString(rawSubscription, 'endpoint', 'subscription.endpoint', 1, Infinity);
    if (!endpoint.startsWith('https://') && !endpoint.startsWith('http://')) {
      throw validationError('subscription.endpoint must be an http(s) URL');
    }
    const keys = optionalObject(rawSubscription, 'keys', 'subscription.keys');
    if (keys === null) {
      throw validationError('subscription.keys is required');
    }
    subscription = {
      endpoint,
      keys: {
        p256dh: requiredString(keys, 'p256dh', 'subscription.keys.p256dh', 1, Infinity),
        auth: requiredString(keys, 'auth', 'subscription.keys.auth', 1, Infinity),
      },
    };
  }

  const topics: string[] = [];
  const rawTopics = body['topics'];
  if (!isAbsent(rawTopics)) {
    if (!Array.isArray(rawTopics)) {
      throw validationError('topics must be an array of strings');
    }
    if (rawTopics.length > MAX_TOPICS) {
      throw validationError(`topics must contain at most ${MAX_TOPICS} entries`);
    }
    rawTopics.forEach((topic, index) => {
      const value = checkString(topic, `topics[${index}]`, 1, 128);
      if (!topics.includes(value)) topics.push(value);
    });
  }

  const deviceMeta = optionalObject(body, 'device_meta', 'device_meta') ?? {};

  const encryptionKey = optionalString(body, 'encryption_key', 'encryption_key', 1, 64);
  if (encryptionKey !== null && !ENCRYPTION_KEY_PATTERN.test(encryptionKey)) {
    throw validationError('encryption_key must be standard base64 of exactly 32 bytes');
  }

  return {
    user_id: userId,
    tenant_id: tenantId,
    platform: platform as Platform,
    token,
    subscription,
    topics,
    device_meta: deviceMeta,
    encryption_key: encryptionKey,
  };
}

export function validateUnregister(input: unknown): UnregisterRequest {
  const body = requireBodyObject(input);
  return { token: requiredString(body, 'token', 'token', 1, 4096) };
}

export function validateDispatch(input: unknown): DispatchRequest {
  const body = requireBodyObject(input);
  const id = requiredString(body, 'id', 'id', 1, 128);

  const rawTarget = body['target'];
  if (isAbsent(rawTarget)) {
    throw validationError('target is required');
  }
  if (!isPlainObject(rawTarget)) {
    throw validationError('target must be an object');
  }
  const target: DispatchTarget = {
    user_id: optionalString(rawTarget, 'user_id', 'target.user_id', 1, 256),
    tenant_id: optionalString(rawTarget, 'tenant_id', 'target.tenant_id', 1, 256),
    topic: optionalString(rawTarget, 'topic', 'target.topic', 1, 256),
  };
  if (target.user_id === null && target.tenant_id === null && target.topic === null) {
    throw validationError('target must set at least one of user_id, tenant_id, topic');
  }

  let notification: NotificationPayload | null = null;
  const rawNotification = optionalObject(body, 'notification', 'notification');
  if (rawNotification !== null) {
    notification = {
      title: requiredString(rawNotification, 'title', 'notification.title', 1, 512),
      body: optionalString(rawNotification, 'body', 'notification.body', 0, 4096) ?? '',
      icon: optionalString(rawNotification, 'icon', 'notification.icon', 0, 2048),
      click_action: optionalString(rawNotification, 'click_action', 'notification.click_action', 0, 2048),
    };
  }

  const data = optionalObject(body, 'data', 'data') ?? {};
  if (notification === null && Object.keys(data).length === 0) {
    throw validationError('dispatch must contain a notification or non-empty data');
  }

  const rawOptions = optionalObject(body, 'options', 'options') ?? {};
  const collapseKey = optionalString(rawOptions, 'collapse_key', 'options.collapse_key', 1, 128);
  const collapseWindow = optionalInteger(
    rawOptions,
    'collapse_window_ms',
    'options.collapse_window_ms',
    0,
    PROTOCOL.MAX_COLLAPSE_WINDOW_MS,
  );
  const ttl = optionalInteger(rawOptions, 'ttl_seconds', 'options.ttl_seconds', 0, PROTOCOL.MAX_TTL_SECONDS);
  const rawPriority = rawOptions['priority'];
  let priority: Priority = 'normal';
  if (!isAbsent(rawPriority)) {
    if (rawPriority !== 'high' && rawPriority !== 'normal') {
      throw validationError("options.priority must be 'high' or 'normal'");
    }
    priority = rawPriority;
  }

  const options: DispatchOptions = {
    collapse_key: collapseKey,
    collapse_window_ms:
      collapseKey === null ? 0 : (collapseWindow ?? PROTOCOL.DEFAULT_COLLAPSE_WINDOW_MS),
    ttl_seconds: ttl ?? PROTOCOL.DEFAULT_TTL_SECONDS,
    priority,
  };

  return { id, target, notification, data, options };
}

export type ClientFrameParseResult =
  | { ok: true; frame: ClientFrame }
  | { ok: false; message: string };

/** Parses a client → server WebSocket frame (PROTOCOL.md §6.2, §6.4). */
export function parseClientFrame(raw: string | null): ClientFrameParseResult {
  if (raw === null) {
    return { ok: false, message: 'binary frames are not supported' };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, message: 'frame is not valid JSON' };
  }
  if (!isPlainObject(value)) {
    return { ok: false, message: 'frame must be a JSON object' };
  }
  const type = value['type'];
  if (type === 'PING') {
    return { ok: true, frame: { type: 'PING' } };
  }
  if (type === 'ACK') {
    const messageId = value['message_id'];
    if (typeof messageId !== 'string' || messageId.length === 0) {
      return { ok: false, message: 'ACK requires a non-empty message_id' };
    }
    return { ok: true, frame: { type: 'ACK', message_id: messageId } };
  }
  return { ok: false, message: `unknown frame type ${JSON.stringify(type)}` };
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Decodes and parses a raw JSON body, mapping failures to INVALID_JSON. */
export function parseJsonBody(raw: Uint8Array): unknown {
  let text: string;
  try {
    text = strictUtf8.decode(raw);
  } catch {
    throw new TingPingError(400, 'INVALID_JSON', 'body is not valid UTF-8');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new TingPingError(400, 'INVALID_JSON', 'body is not valid JSON');
  }
}
