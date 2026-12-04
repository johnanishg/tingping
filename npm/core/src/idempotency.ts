import { PROTOCOL } from './types.js';

/**
 * Remembers recently accepted `(api key, event id)` pairs (PROTOCOL.md §7.5).
 * Entries expire after `windowMs`; the cache keeps at most `maxEntries`, evicting
 * the oldest first.
 */
export class IdempotencyCache {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly windowMs: number = PROTOCOL.IDEMPOTENCY_WINDOW_MS,
    private readonly maxEntries: number = PROTOCOL.IDEMPOTENCY_MAX_ENTRIES,
  ) {}

  /** Returns true if `key` was already seen in the window; otherwise records it. */
  checkAndRemember(key: string, now: number): boolean {
    this.evictExpired(now);
    const acceptedAt = this.seen.get(key);
    if (acceptedAt !== undefined && now - acceptedAt < this.windowMs) {
      return true;
    }
    this.seen.delete(key);
    this.seen.set(key, now);
    while (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next();
      if (oldest.done === true) break;
      this.seen.delete(oldest.value);
    }
    return false;
  }

  get size(): number {
    return this.seen.size;
  }

  private evictExpired(now: number): void {
    // Insertion order is acceptance order, so expired entries are at the front.
    for (const [key, acceptedAt] of this.seen) {
      if (now - acceptedAt < this.windowMs) break;
      this.seen.delete(key);
    }
  }
}
