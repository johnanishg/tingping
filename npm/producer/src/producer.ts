import { PRODUCER_BACKOFF, backoffDelay, parseRetryAfter, type BackoffConfig } from './backoff.js';
import { OutboxQueue, openSqlite, type OutboxRow, type SqliteDatabase } from './queue.js';
import { buildDispatchBody, type SendInput } from './send-input.js';
import { signRequest } from './signer.js';
import { newEventId } from './ulid.js';

export const PRODUCER_VERSION = '0.1.0';

/** What to do with a response (PROTOCOL.md §4.5). */
export type ResponseAction = 'delivered' | 'retry' | 'dead';

/** Classifies an HTTP status for the outbox (PROTOCOL.md §4.5). */
export function classifyStatus(status: number): ResponseAction {
  if (status >= 200 && status < 300) return 'delivered';
  if (status === 401 || status === 408 || status === 425 || status === 429 || status >= 500) return 'retry';
  return 'dead';
}

export interface TingPingProducerOptions {
  /** Full URL of the server's dispatch endpoint, e.g. `https://api.example.com/tingping/dispatch`. */
  endpoint: string;
  apiKey: string;
  apiSecret: string;
  /** SQLite outbox file. Default `tingping_outbox.db` in the working directory; `:memory:` disables durability. */
  sqlitePath?: string;
  /** Bring your own database (e.g. a better-sqlite3 `Database`). Takes precedence over `sqlitePath`. */
  database?: SqliteDatabase;
  /** HTTP client. Default: global `fetch`. */
  fetch?: typeof fetch;
  /** Per-attempt timeout. Default 10 000 ms. */
  requestTimeoutMs?: number;
  /** Retry backoff. Default 1 s doubling to 60 s with ±20 % jitter. */
  backoff?: Partial<BackoffConfig>;
  /** Attempts before an event is dead-lettered. Default 0 = retry forever. */
  maxAttempts?: number;
  /** Start sending immediately. Default true; otherwise call `start()`. */
  autoStart?: boolean;
  /** Called after the server accepted an event. */
  onDelivered?: (eventId: string) => void;
  /** Called when an event is dead-lettered. */
  onDeadLetter?: (row: OutboxRow, reason: string) => void;
  /** Called on every failed attempt that will be retried. */
  onRetry?: (row: OutboxRow, reason: string, delayMs: number) => void;
  /** Clock and randomness, injectable for tests. */
  now?: () => number;
  random?: () => number;
}

export interface ProducerStats {
  pending: number;
  dead: number;
}

export class ProducerClosedError extends Error {
  constructor() {
    super('the producer has been closed');
    this.name = 'ProducerClosedError';
  }
}

interface AttemptOutcome {
  action: ResponseAction;
  reason: string;
  retryAfterMs?: number;
}

/**
 * Offline-first producer. Every `send()` is written to a local SQLite outbox
 * before any network I/O; a background worker delivers the outbox strictly in
 * order, signing each attempt with HMAC-SHA256 and backing off with jitter while
 * the server is unreachable.
 */
export class TingPingProducer {
  private readonly queue: OutboxQueue;
  private readonly ownsDatabase: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly backoff: BackoffConfig;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pumping: Promise<void> | undefined;
  private running = false;
  private closed = false;
  private idleWaiters: Array<() => void> = [];
  private inflight: AbortController | undefined;

  constructor(private readonly options: TingPingProducerOptions) {
    if (!options.endpoint || !options.apiKey || !options.apiSecret) {
      throw new TypeError('endpoint, apiKey and apiSecret are required');
    }
    const database = options.database ?? openSqlite(options.sqlitePath ?? 'tingping_outbox.db');
    this.ownsDatabase = options.database === undefined;
    this.queue = new OutboxQueue(database);
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') throw new TypeError('no fetch implementation available');
    this.fetchImpl = fetchImpl;
    this.backoff = { ...PRODUCER_BACKOFF, ...options.backoff };
    this.timeoutMs = options.requestTimeoutMs ?? 10_000;
    this.maxAttempts = options.maxAttempts ?? 0;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    if (options.autoStart !== false) this.start();
  }

  /**
   * Persists an event to the outbox and returns its event id. The event is durable
   * when this returns; delivery happens in the background.
   */
  send(input: SendInput): string {
    if (this.closed) throw new ProducerClosedError();
    const body = buildDispatchBody(input, () => newEventId(this.now()));
    const eventId = body['id'] as string;
    this.queue.enqueue(eventId, JSON.stringify(body), this.now());
    this.kick();
    return eventId;
  }

  /** Starts (or resumes) background delivery. */
  start(): void {
    if (this.closed) throw new ProducerClosedError();
    this.running = true;
    this.kick();
  }

  /** Pauses background delivery; queued events stay on disk. */
  stop(): void {
    this.running = false;
    this.clearTimer();
  }

  /** Skips the current backoff wait, e.g. when the host detects that the network is back. */
  wake(): void {
    if (this.closed) return;
    this.queue.retryNow(this.now());
    this.clearTimer();
    this.kick();
  }

  stats(): ProducerStats {
    return { pending: this.queue.pendingCount(), dead: this.queue.deadCount() };
  }

  deadLetters(limit?: number): OutboxRow[] {
    return this.queue.deadLetters(limit);
  }

  /** Re-queues every dead letter at the end of the outbox. */
  retryDeadLetters(): number {
    const count = this.queue.requeueDead(this.now());
    this.kick();
    return count;
  }

  purgeDeadLetters(): number {
    return this.queue.purgeDead();
  }

  /**
   * Waits until no pending events remain. Resolves true when drained, false when
   * `timeoutMs` elapses first.
   */
  async flush(timeoutMs = 30_000): Promise<boolean> {
    if (this.queue.pendingCount() === 0) return true;
    this.kick();
    return new Promise<boolean>((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.idleWaiters = this.idleWaiters.filter((w) => w !== onIdle);
        resolve(false);
      }, timeoutMs);
      const onIdle = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(true);
      };
      this.idleWaiters.push(onIdle);
    });
  }

  /**
   * Stops the worker and closes the outbox. Pending events stay on disk and are
   * sent by the next producer that opens the same file.
   */
  async close(options: { flushTimeoutMs?: number } = {}): Promise<void> {
    if (this.closed) return;
    if ((options.flushTimeoutMs ?? 0) > 0) await this.flush(options.flushTimeoutMs);
    this.closed = true;
    this.running = false;
    this.clearTimer();
    // Abandon an in-flight attempt; the row stays pending and is retried next time.
    this.inflight?.abort();
    await this.pumping;
    for (const waiter of this.idleWaiters.splice(0)) waiter();
    if (this.ownsDatabase) this.queue.close();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private kick(): void {
    if (!this.running || this.closed || this.pumping !== undefined || this.timer !== undefined) return;
    this.pumping = this.pump().finally(() => {
      this.pumping = undefined;
    });
  }

  private notifyIdle(): void {
    for (const waiter of this.idleWaiters.splice(0)) waiter();
  }

  private async pump(): Promise<void> {
    // Yield once so that synchronous callers (send) return before network I/O starts.
    await Promise.resolve();
    while (this.running && !this.closed) {
      const head = this.queue.head();
      if (head === undefined) {
        this.notifyIdle();
        return;
      }
      const wait = head.nextAttemptAt - this.now();
      if (wait > 0) {
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.kick();
        }, wait);
        return;
      }
      const outcome = await this.attempt(head);
      if (this.closed) return;
      this.record(head, outcome);
    }
  }

  private record(row: OutboxRow, outcome: AttemptOutcome): void {
    if (outcome.action === 'delivered') {
      this.queue.markSent(row.seq);
      this.options.onDelivered?.(row.eventId);
      return;
    }
    const attempts = row.attempts + 1;
    if (outcome.action === 'dead' || (this.maxAttempts > 0 && attempts >= this.maxAttempts)) {
      this.queue.markDead(row.seq, attempts, outcome.reason);
      this.options.onDeadLetter?.({ ...row, attempts, status: 'dead', lastError: outcome.reason }, outcome.reason);
      return;
    }
    let delay = backoffDelay(attempts, this.backoff, this.random());
    if (outcome.retryAfterMs !== undefined) {
      delay = Math.min(this.backoff.maxMs, Math.max(delay, outcome.retryAfterMs));
    }
    this.queue.markRetry(row.seq, attempts, this.now() + delay, outcome.reason);
    this.options.onRetry?.({ ...row, attempts, lastError: outcome.reason }, outcome.reason, delay);
  }

  private async attempt(row: OutboxRow): Promise<AttemptOutcome> {
    const controller = new AbortController();
    this.inflight = controller;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    // Settle on abort even if a custom fetch implementation ignores the signal.
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    aborted.catch(() => undefined);
    try {
      const request = this.fetchImpl(this.options.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'user-agent': `tingping-producer-node/${PRODUCER_VERSION}`,
          ...signRequest(this.options.apiKey, this.options.apiSecret, row.body, this.now()),
        },
        body: row.body,
        signal: controller.signal,
      });
      const response = await Promise.race([request, aborted]);
      const text = await response.text().catch(() => '');
      const action = classifyStatus(response.status);
      const outcome: AttemptOutcome = { action, reason: `HTTP ${response.status}${describeError(text)}` };
      const retryAfter = parseRetryAfter(response.headers.get('retry-after'), this.now());
      if (retryAfter !== undefined) outcome.retryAfterMs = retryAfter;
      return outcome;
    } catch (error) {
      const reason = timedOut
        ? `timed out after ${this.timeoutMs} ms`
        : controller.signal.aborted
          ? 'aborted by close()'
        : `network error: ${error instanceof Error ? error.message : String(error)}`;
      return { action: 'retry', reason };
    } finally {
      clearTimeout(timeout);
      this.inflight = undefined;
    }
  }
}

function describeError(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown } };
    const code = parsed.error?.code;
    return typeof code === 'string' ? ` ${code}` : '';
  } catch {
    return '';
  }
}
