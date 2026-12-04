import { describe, expect, it } from 'vitest';
import { backoffDelay, CLIENT_BACKOFF } from '../src/index.js';
import { loadContract } from '../../test-utils/contract.js';

describe('contract: client backoff vectors', () => {
  const fixture = loadContract<any>('backoff_vectors.json');
  const cases = (fixture.cases as Array<{ config: string; attempt: number; r: number; delay_ms: number }>).filter((c) => c.config === 'client');

  it('has client cases to check', () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  it('uses the protocol schedule', () => {
    expect(CLIENT_BACKOFF).toEqual({
      initialMs: fixture.configs.client.initial_ms,
      multiplier: fixture.configs.client.multiplier,
      maxMs: fixture.configs.client.max_ms,
      jitter: fixture.configs.client.jitter,
    });
  });

  it.each(cases)('attempt $attempt r=$r → $delay_ms', (c) => {
    expect(backoffDelay(c.attempt, CLIENT_BACKOFF, c.r)).toBe(c.delay_ms);
  });
});
