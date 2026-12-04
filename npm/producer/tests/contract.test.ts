import { describe, expect, it } from 'vitest';
import {
  backoffDelay,
  buildDispatchBody,
  classifyStatus,
  computeSignature,
  encodeUlid,
  OutboxQueue,
  openSqlite,
  parseRetryAfter,
  type BackoffConfig,
} from '../src/index.js';
import { loadContract, toSendInput } from '../../test-utils/contract.js';

describe('contract: HMAC vectors', () => {
  it.each(loadContract<Array<Record<string, string>>>('hmac_vectors.json'))('$name', (v) => {
    expect(computeSignature(v['secret']!, v['timestamp']!, v['body']!)).toBe(v['signature']);
  });
});

describe('contract: ULID vectors', () => {
  it.each(loadContract<Array<{ time_ms: number; random_hex: string; ulid: string }>>('ulid_vectors.json'))('$ulid', (v) => {
    expect(encodeUlid(v.time_ms, Buffer.from(v.random_hex, 'hex'))).toBe(v.ulid);
  });
});

describe('contract: backoff vectors', () => {
  const fixture = loadContract<{
    configs: Record<string, { initial_ms: number; multiplier: number; max_ms: number; jitter: number }>;
    cases: Array<{ config: string; attempt: number; r: number; delay_ms: number }>;
  }>('backoff_vectors.json');
  const configs: Record<string, BackoffConfig> = Object.fromEntries(
    Object.entries(fixture.configs).map(([name, c]) => [
      name,
      { initialMs: c.initial_ms, multiplier: c.multiplier, maxMs: c.max_ms, jitter: c.jitter },
    ]),
  );
  it.each(fixture.cases)('$config attempt $attempt r=$r → $delay_ms', (c) => {
    expect(backoffDelay(c.attempt, configs[c.config], c.r)).toBe(c.delay_ms);
  });
});

describe('contract: send() → dispatch body', () => {
  const { cases } = loadContract<{ cases: Array<{ name: string; input: Record<string, unknown>; body?: unknown; error?: boolean }> }>(
    'producer_cases.json',
  );
  it.each(cases)('$name', (c) => {
    const input = toSendInput(c.input);
    if (c.error === true) expect(() => buildDispatchBody(input, () => 'evt_x')).toThrow(TypeError);
    else expect(buildDispatchBody(input, () => 'evt_x')).toEqual(c.body);
  });
});

describe('contract: retry classification', () => {
  const fixture = loadContract<{
    cases: Array<{ status: number; action: string }>;
    retry_after: Array<{ header: string; now_ms: number; ms: number | null }>;
  }>('retry_classification.json');
  it.each(fixture.cases)('HTTP $status → $action', (c) => {
    expect(classifyStatus(c.status)).toBe(c.action);
  });
  it.each(fixture.retry_after)('Retry-After "$header"', (c) => {
    expect(parseRetryAfter(c.header, c.now_ms) ?? null).toBe(c.ms);
  });
});

describe('contract: outbox schema', () => {
  it('creates exactly the shared schema', () => {
    const expected = loadContract<{ columns: unknown[]; indexes: string[] }>('outbox_schema.json');
    const db = openSqlite(':memory:');
    new OutboxQueue(db);
    const columns = db.prepare('PRAGMA table_info(tingping_outbox)').all() as Array<Record<string, unknown>>;
    expect(columns.map(({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull, dflt_value, pk }))).toEqual(
      expected.columns,
    );
    const indexes = (db.prepare('PRAGMA index_list(tingping_outbox)').all() as Array<{ name: string }>)
      .map((i) => i.name)
      .filter((n) => !n.startsWith('sqlite_autoindex'))
      .sort();
    expect(indexes).toEqual(expected.indexes);
    db.close();
  });
});
