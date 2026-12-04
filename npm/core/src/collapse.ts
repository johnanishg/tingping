import type { DispatchRequest, NotificationPayload, Priority } from './types.js';

/** A message ready for fan-out, possibly merged from several events. */
export interface CollapsedMessage {
  /** The dispatch to deliver: the latest event, with merged priority and content. */
  dispatch: DispatchRequest;
  /** How many events were merged into this message (≥ 1). */
  collapsedCount: number;
}

/**
 * Overrides the default "latest event wins" merge (PROTOCOL.md §7.6).
 * Receives the merged events oldest-first (at most the last 1000).
 */
export type CollapseFormatter = (
  events: readonly DispatchRequest[],
  collapsedCount: number,
) => { notification: NotificationPayload | null; data: Record<string, unknown> };

interface Bucket {
  latest: DispatchRequest;
  count: number;
  priority: Priority;
  events: DispatchRequest[];
  timer: ReturnType<typeof setTimeout>;
}

const MAX_RETAINED_EVENTS = 1000;

/** The bucket key: collapse key plus the full target (PROTOCOL.md §7.6). */
export function collapseBucketKey(dispatch: DispatchRequest): string {
  const { target, options } = dispatch;
  return JSON.stringify([options.collapse_key, target.user_id, target.tenant_id, target.topic]);
}

/**
 * Debounces bursts of events that share a `collapse_key` and target into a single
 * delivery per fixed window. Uses the global timer functions so tests can drive it
 * with fake timers.
 */
export class BurstCollapser {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly onFlush: (message: CollapsedMessage) => void,
    private readonly formatter?: CollapseFormatter,
  ) {}

  submit(dispatch: DispatchRequest): void {
    const { collapse_key: key, collapse_window_ms: windowMs } = dispatch.options;
    if (key === null || windowMs <= 0) {
      this.onFlush({ dispatch, collapsedCount: 1 });
      return;
    }
    const bucketKey = collapseBucketKey(dispatch);
    const bucket = this.buckets.get(bucketKey);
    if (bucket !== undefined) {
      bucket.latest = dispatch;
      bucket.count += 1;
      if (dispatch.options.priority === 'high') bucket.priority = 'high';
      if (this.formatter !== undefined) {
        bucket.events.push(dispatch);
        if (bucket.events.length > MAX_RETAINED_EVENTS) bucket.events.shift();
      }
      return;
    }
    const timer = setTimeout(() => this.flushBucket(bucketKey), windowMs);
    this.buckets.set(bucketKey, {
      latest: dispatch,
      count: 1,
      priority: dispatch.options.priority,
      events: this.formatter !== undefined ? [dispatch] : [],
      timer,
    });
  }

  /** Delivers every open bucket immediately (used on shutdown). */
  flushAll(): void {
    for (const key of [...this.buckets.keys()]) this.flushBucket(key);
  }

  get pendingBuckets(): number {
    return this.buckets.size;
  }

  private flushBucket(bucketKey: string): void {
    const bucket = this.buckets.get(bucketKey);
    if (bucket === undefined) return;
    this.buckets.delete(bucketKey);
    clearTimeout(bucket.timer);
    let { notification, data } = bucket.latest;
    if (this.formatter !== undefined) {
      ({ notification, data } = this.formatter(bucket.events, bucket.count));
    }
    this.onFlush({
      dispatch: {
        ...bucket.latest,
        notification,
        data,
        options: { ...bucket.latest.options, priority: bucket.priority },
      },
      collapsedCount: bucket.count,
    });
  }
}
