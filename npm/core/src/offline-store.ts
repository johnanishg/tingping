import { PROTOCOL, type NotificationFrame } from './types.js';

/** One frame waiting for a device to (re)connect and ACK it. */
export interface BufferedFrame {
  messageId: string;
  frame: NotificationFrame;
  /** Epoch ms after which the frame is discarded. */
  expiresAt: number;
  /**
   * Owner of the device when the frame was buffered. Frames are never flushed to a
   * session of a different user (a token can change owner on re-registration).
   */
  userId?: string;
}

/**
 * Store-and-forward buffer keyed by device token (PROTOCOL.md §7.2).
 *
 * The default implementation is in-memory. Multi-instance deployments can supply
 * a shared implementation (Redis, SQL, …) through `TingPingEngineOptions.offlineStore`.
 */
export interface OfflineStore {
  /** Appends a frame, evicting the oldest frames beyond the per-device cap. */
  append(deviceId: string, entry: BufferedFrame): Promise<void>;
  /** Unexpired frames for a device in FIFO order. */
  list(deviceId: string, now: number): Promise<BufferedFrame[]>;
  /** Removes one frame. Returns whether it existed. */
  remove(deviceId: string, messageId: string): Promise<boolean>;
  /** Drops every frame for a device. */
  clear(deviceId: string): Promise<void>;
  /** Drops expired frames everywhere. Returns how many were dropped. */
  purgeExpired(now: number): Promise<number>;
  /** Total number of buffered frames (for stats). */
  count(): Promise<number>;
}

export interface InMemoryOfflineStoreOptions {
  maxPerDevice?: number;
}

export class InMemoryOfflineStore implements OfflineStore {
  private readonly queues = new Map<string, BufferedFrame[]>();
  private readonly maxPerDevice: number;

  constructor(options: InMemoryOfflineStoreOptions = {}) {
    this.maxPerDevice = options.maxPerDevice ?? PROTOCOL.MAX_BUFFERED_PER_DEVICE;
    if (!Number.isInteger(this.maxPerDevice) || this.maxPerDevice < 1) {
      throw new RangeError('maxPerDevice must be a positive integer');
    }
  }

  append(deviceId: string, entry: BufferedFrame): Promise<void> {
    let queue = this.queues.get(deviceId);
    if (queue === undefined) {
      queue = [];
      this.queues.set(deviceId, queue);
    }
    const existing = queue.findIndex((item) => item.messageId === entry.messageId);
    if (existing !== -1) queue.splice(existing, 1);
    queue.push({ ...entry });
    if (queue.length > this.maxPerDevice) {
      queue.splice(0, queue.length - this.maxPerDevice);
    }
    return Promise.resolve();
  }

  list(deviceId: string, now: number): Promise<BufferedFrame[]> {
    const queue = this.queues.get(deviceId);
    if (queue === undefined) return Promise.resolve([]);
    const live = queue.filter((item) => item.expiresAt > now);
    if (live.length !== queue.length) this.replace(deviceId, live);
    return Promise.resolve(live.map((item) => ({ ...item })));
  }

  remove(deviceId: string, messageId: string): Promise<boolean> {
    const queue = this.queues.get(deviceId);
    if (queue === undefined) return Promise.resolve(false);
    const index = queue.findIndex((item) => item.messageId === messageId);
    if (index === -1) return Promise.resolve(false);
    queue.splice(index, 1);
    if (queue.length === 0) this.queues.delete(deviceId);
    return Promise.resolve(true);
  }

  clear(deviceId: string): Promise<void> {
    this.queues.delete(deviceId);
    return Promise.resolve();
  }

  purgeExpired(now: number): Promise<number> {
    let dropped = 0;
    for (const [deviceId, queue] of [...this.queues]) {
      const live = queue.filter((item) => item.expiresAt > now);
      dropped += queue.length - live.length;
      this.replace(deviceId, live);
    }
    return Promise.resolve(dropped);
  }

  count(): Promise<number> {
    let total = 0;
    for (const queue of this.queues.values()) total += queue.length;
    return Promise.resolve(total);
  }

  private replace(deviceId: string, queue: BufferedFrame[]): void {
    if (queue.length === 0) this.queues.delete(deviceId);
    else this.queues.set(deviceId, queue);
  }
}
