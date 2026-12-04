import type { DeviceRegistration, NotificationFrame, Priority } from '../types.js';

/** Per-message options a push driver needs. */
export interface PushContext {
  ttlSeconds: number;
  priority: Priority;
  collapseKey: string | null;
}

/**
 * Outcome of a push attempt (PROTOCOL.md §7.2):
 *
 * - `delivered`: the OS can show the complete notification; the buffered frame is dropped.
 * - `wakeup`: only a wake-up / truncated payload was sent; the frame stays buffered.
 * - `gone`: the token is permanently invalid; the device is removed from storage.
 * - `failed`: transient or unknown failure; the frame stays buffered.
 */
export type DriverResult =
  | { status: 'delivered' }
  | { status: 'wakeup' }
  | { status: 'gone'; reason: string }
  | { status: 'failed'; reason: string; error?: unknown };

/**
 * A push transport. Built-in drivers cover Web Push and APNs; hosts can add
 * their own (for example an Android wake-up relay) through
 * `TingPingEngineOptions.drivers`. Custom drivers take precedence over built-ins.
 */
export interface PushDriver {
  /** Short name used in events and logs, e.g. `webpush`. */
  readonly name: string;
  /** Whether this driver can reach the given device. */
  supports(device: DeviceRegistration): boolean;
  send(device: DeviceRegistration, frame: NotificationFrame, context: PushContext): Promise<DriverResult>;
  /** Releases connections. Called by `TingPingEngine.close()`. */
  close?(): Promise<void>;
}
