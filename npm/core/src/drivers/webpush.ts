import { generateVAPIDKeys, sendNotification } from 'web-push';
import { fitPayload } from '../frames.js';
import { PROTOCOL, type DeviceRegistration, type NotificationFrame, type WebPushSubscription } from '../types.js';
import type { DriverResult, PushContext, PushDriver } from './driver.js';

/** VAPID credentials (RFC 8292). Keys are URL-safe base64 as produced by `generateVapidKeys()`. */
export interface VapidConfig {
  /** `mailto:` or `https:` contact URI for the push service operator. */
  subject: string;
  publicKey: string;
  privateKey: string;
}

export interface WebPushSendOptions {
  vapidDetails: VapidConfig;
  TTL: number;
  urgency: 'high' | 'normal';
  timeout: number;
}

/** The transport call, injectable for tests. Rejects with an error carrying `statusCode` on HTTP failures. */
export type WebPushSender = (
  subscription: WebPushSubscription,
  payload: string,
  options: WebPushSendOptions,
) => Promise<unknown>;

export interface WebPushDriverOptions {
  vapid: VapidConfig;
  sender?: WebPushSender;
  /** Request timeout in ms. Default 10 000. */
  timeoutMs?: number;
}

const defaultSender: WebPushSender = (subscription, payload, options) =>
  sendNotification(subscription, payload, options);

function statusCodeOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const value = (error as { statusCode: unknown }).statusCode;
    return typeof value === 'number' ? value : undefined;
  }
  return undefined;
}

/** W3C Web Push driver using VAPID (PROTOCOL.md §7.3). */
export class WebPushDriver implements PushDriver {
  readonly name = 'webpush';
  private readonly vapid: VapidConfig;
  private readonly sender: WebPushSender;
  private readonly timeoutMs: number;

  constructor(options: WebPushDriverOptions) {
    if (!options.vapid.subject || !options.vapid.publicKey || !options.vapid.privateKey) {
      throw new TypeError('vapid.subject, vapid.publicKey and vapid.privateKey are required');
    }
    this.vapid = options.vapid;
    this.sender = options.sender ?? defaultSender;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  get publicKey(): string {
    return this.vapid.publicKey;
  }

  supports(device: DeviceRegistration): boolean {
    return device.platform === 'web' && device.subscription !== null;
  }

  async send(device: DeviceRegistration, frame: NotificationFrame, context: PushContext): Promise<DriverResult> {
    if (device.subscription === null) {
      return { status: 'failed', reason: 'device has no Web Push subscription' };
    }
    const fitted = fitPayload(frame, (f) => JSON.stringify(f), PROTOCOL.PUSH_PAYLOAD_LIMIT_BYTES);
    try {
      await this.sender(device.subscription, fitted.payload, {
        vapidDetails: this.vapid,
        TTL: context.ttlSeconds,
        urgency: context.priority === 'high' ? 'high' : 'normal',
        timeout: this.timeoutMs,
      });
    } catch (error) {
      const status = statusCodeOf(error);
      if (status === 404 || status === 410) {
        return { status: 'gone', reason: `push service responded ${status}` };
      }
      return {
        status: 'failed',
        reason: status === undefined ? 'push request failed' : `push service responded ${status}`,
        error,
      };
    }
    return fitted.level === 0 ? { status: 'delivered' } : { status: 'wakeup' };
  }
}

/** Generates a VAPID key pair (URL-safe base64), usable by both the npm and PyPI servers. */
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  return generateVAPIDKeys();
}
