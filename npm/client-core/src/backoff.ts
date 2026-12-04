/** Jittered exponential backoff (PROTOCOL.md §7.4). */
export interface BackoffConfig {
  initialMs: number;
  multiplier: number;
  maxMs: number;
  jitter: number;
}

/** Client reconnect schedule: 1 s doubling up to 30 s, ±20 % jitter. */
export const CLIENT_BACKOFF: BackoffConfig = { initialMs: 1000, multiplier: 2, maxMs: 30_000, jitter: 0.2 };

export function backoffDelay(attempt: number, config: BackoffConfig = CLIENT_BACKOFF, r: number = Math.random()): number {
  const n = Math.max(1, Math.floor(attempt));
  const base = Math.min(config.maxMs, config.initialMs * config.multiplier ** (n - 1));
  return Math.floor(Math.min(config.maxMs, base * (1 + config.jitter * (2 * r - 1))));
}
