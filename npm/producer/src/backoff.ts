/** Jittered exponential backoff (PROTOCOL.md §7.4). */
export interface BackoffConfig {
  initialMs: number;
  multiplier: number;
  maxMs: number;
  /** Fraction of the delay to jitter by, in both directions. */
  jitter: number;
}

export const PRODUCER_BACKOFF: BackoffConfig = { initialMs: 1000, multiplier: 2, maxMs: 60_000, jitter: 0.2 };

/**
 * Delay before retry number `attempt` (1-based):
 *
 *   base  = min(max, initial × multiplier^(attempt − 1))
 *   delay = floor(min(max, base × (1 + jitter × (2r − 1))))
 */
export function backoffDelay(attempt: number, config: BackoffConfig = PRODUCER_BACKOFF, r: number = Math.random()): number {
  const n = Math.max(1, Math.floor(attempt));
  const base = Math.min(config.maxMs, config.initialMs * config.multiplier ** (n - 1));
  return Math.floor(Math.min(config.maxMs, base * (1 + config.jitter * (2 * r - 1))));
}

/**
 * Parses a `Retry-After` header (delta seconds or HTTP date) into milliseconds.
 * Returns undefined when absent or unparseable.
 */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | undefined {
  if (value === null || value === undefined || value.trim() === '') return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - nowMs);
}
