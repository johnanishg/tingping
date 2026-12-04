import type { Priority } from './types.js';

/**
 * Flat, camelCase description of one notification event. Used by
 * `TingPingEngine.send()` and by `@tingping/producer`.
 */
export interface SendInput {
  /** Event id / idempotency key. Generated (`evt_<ULID>`) when omitted. */
  id?: string;
  userId?: string | null;
  tenantId?: string | null;
  topic?: string | null;
  title?: string;
  body?: string;
  icon?: string;
  clickAction?: string;
  data?: Record<string, unknown>;
  collapseKey?: string;
  collapseWindowMs?: number;
  ttlSeconds?: number;
  priority?: Priority;
}

function present<T>(value: T | null | undefined): value is T {
  return value !== undefined && value !== null;
}

/**
 * Maps a {@link SendInput} onto a `POST /dispatch` body following the rules in
 * tests/contract/producer_cases.json. Throws `TypeError` for inputs that can never
 * be valid.
 */
export function buildDispatchBody(input: SendInput, newId: () => string): Record<string, unknown> {
  const target = {
    user_id: input.userId ?? null,
    tenant_id: input.tenantId ?? null,
    topic: input.topic ?? null,
  };
  if (target.user_id === null && target.tenant_id === null && target.topic === null) {
    throw new TypeError('one of userId, tenantId or topic is required');
  }
  const hasData = present(input.data) && Object.keys(input.data).length > 0;
  if (!present(input.title)) {
    if (present(input.body) || present(input.icon) || present(input.clickAction)) {
      throw new TypeError('body, icon and clickAction require a title');
    }
    if (!hasData) {
      throw new TypeError('a title or non-empty data is required');
    }
  }
  if (present(input.priority) && input.priority !== 'high' && input.priority !== 'normal') {
    throw new TypeError("priority must be 'high' or 'normal'");
  }

  const body: Record<string, unknown> = { id: input.id ?? newId(), target };
  if (present(input.title)) {
    const notification: Record<string, unknown> = { title: input.title };
    if (present(input.body)) notification['body'] = input.body;
    if (present(input.icon)) notification['icon'] = input.icon;
    if (present(input.clickAction)) notification['click_action'] = input.clickAction;
    body['notification'] = notification;
  }
  body['data'] = input.data ?? {};

  const options: Record<string, unknown> = {};
  if (present(input.collapseKey)) options['collapse_key'] = input.collapseKey;
  if (present(input.collapseWindowMs)) options['collapse_window_ms'] = input.collapseWindowMs;
  if (present(input.ttlSeconds)) options['ttl_seconds'] = input.ttlSeconds;
  if (present(input.priority)) options['priority'] = input.priority;
  if (Object.keys(options).length > 0) body['options'] = options;
  return body;
}
