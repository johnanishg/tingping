/**
 * Loads the shared cross-language fixtures in tests/contract/ and expands their
 * macros. The PyPI test suites implement the same expansion (see
 * pypi/core/tests/contract_fixtures.py and its producer twin).
 *
 *   {"$repeat": [s, n]}         → s repeated n times
 *   {"$pad_to_bytes": [s, n]}   → s followed by spaces up to n UTF-8 bytes
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const CONTRACT_DIR = resolve(here, '..', '..', 'tests', 'contract');

export function expandMacros(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expandMacros);
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 1 && keys[0] === '$repeat') {
      const [text, count] = record['$repeat'] as [string, number];
      return text.repeat(count);
    }
    if (keys.length === 1 && keys[0] === '$pad_to_bytes') {
      const [text, size] = record['$pad_to_bytes'] as [string, number];
      const padding = size - Buffer.byteLength(text, 'utf8');
      if (padding < 0) throw new Error('$pad_to_bytes text is already longer than the target');
      return text + ' '.repeat(padding);
    }
    const out: Record<string, unknown> = {};
    for (const key of keys) out[key] = expandMacros(record[key]);
    return out;
  }
  return value;
}

export function loadContract<T = any>(name: string): T {
  const raw = JSON.parse(readFileSync(resolve(CONTRACT_DIR, name), 'utf8')) as unknown;
  return expandMacros(raw) as T;
}

/** A collapse-scenario event after `$burst` expansion. */
export interface ScenarioEvent {
  at_ms: number;
  id: string;
  title: string;
  collapse_key?: string;
  collapse_window_ms?: number;
  priority?: 'high' | 'normal';
  target: { user_id?: string; tenant_id?: string; topic?: string };
}

/** Expands the `$burst` macro used by collapse_scenarios.json. */
export function scenarioEvents(events: unknown): ScenarioEvent[] {
  if (Array.isArray(events)) return events as ScenarioEvent[];
  const burst = (events as { $burst: Record<string, any> }).$burst;
  const out: ScenarioEvent[] = [];
  for (let i = 0; i < burst['count']; i += 1) {
    out.push({
      at_ms: i * burst['every_ms'],
      id: `${burst['id_prefix']}${i + 1}`,
      title: `${burst['title_prefix']}${i + 1}`,
      collapse_key: burst['collapse_key'],
      collapse_window_ms: burst['collapse_window_ms'],
      target: burst['target'],
    });
  }
  return out;
}

/** Builds the dispatch body for a scenario event. */
export function scenarioDispatch(event: ScenarioEvent): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  if (event.collapse_key !== undefined) options['collapse_key'] = event.collapse_key;
  if (event.collapse_window_ms !== undefined) options['collapse_window_ms'] = event.collapse_window_ms;
  if (event.priority !== undefined) options['priority'] = event.priority;
  return { id: event.id, target: event.target, notification: { title: event.title }, options };
}

const CAMEL: Record<string, string> = {
  event_id: 'id',
  user_id: 'userId',
  tenant_id: 'tenantId',
  topic: 'topic',
  title: 'title',
  body: 'body',
  icon: 'icon',
  click_action: 'clickAction',
  data: 'data',
  collapse_key: 'collapseKey',
  collapse_window_ms: 'collapseWindowMs',
  ttl_seconds: 'ttlSeconds',
  priority: 'priority',
};

/** Maps a producer_cases.json input (Python keyword names) to the TypeScript SendInput. */
export function toSendInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    const mapped = CAMEL[key];
    if (mapped === undefined) throw new Error(`unknown producer input key ${key}`);
    out[mapped] = value;
  }
  return out;
}
