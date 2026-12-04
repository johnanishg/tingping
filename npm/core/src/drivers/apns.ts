import { connect, constants, type ClientHttp2Session } from 'node:http2';
import { createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { sealPayload } from '../encryption.js';
import { fitPayload, type PushFrame } from '../frames.js';
import { PROTOCOL, type DeviceRegistration, type NotificationFrame } from '../types.js';
import type { DriverResult, PushContext, PushDriver } from './driver.js';

/** Direct Apple Push Notification service configuration (token-based `.p8` auth). */
export interface ApnsConfig {
  /** 10-character Apple Developer Team ID. */
  teamId: string;
  /** 10-character Key ID of the `.p8` key. */
  keyId: string;
  /** Contents of the `.p8` file (PEM, `-----BEGIN PRIVATE KEY-----`). */
  privateKey: string;
  /** The app's bundle identifier, sent as `apns-topic`. */
  bundleId: string;
  /** `production` (default) or `sandbox` (development builds). */
  environment?: 'production' | 'sandbox';
  /** Overrides the APNs origin, e.g. for a local test server. */
  endpoint?: string;
  /**
   * `alert` (default): visible notifications, end-to-end encrypted when the device
   * registered an `encryption_key`. `silent`: always send background wake-ups and let
   * the app fetch the frame over the WebSocket.
   */
  mode?: 'alert' | 'silent';
  /** Placeholder shown until the Notification Service Extension decrypts the payload. */
  encryptedAlert?: { title: string; body?: string };
  /** Per-request timeout in ms. Default 10 000. */
  requestTimeoutMs?: number;
}

export interface ApnsRequest {
  path: string;
  headers: Record<string, string>;
  payload: Record<string, unknown>;
  body: string;
  /** The driver result to report when APNs answers 200. */
  onSuccess: 'delivered' | 'wakeup';
}

type ApnsPayloadConfig = Pick<ApnsConfig, 'bundleId' | 'mode' | 'encryptedAlert'>;

const PRODUCTION_ORIGIN = 'https://api.push.apple.com';
const SANDBOX_ORIGIN = 'https://api.sandbox.push.apple.com';
const JWT_REFRESH_MS = 50 * 60 * 1000;
const GONE_REASONS = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic']);
const TOKEN_REASONS = new Set(['ExpiredProviderToken', 'InvalidProviderToken']);

const APNS_TOKEN = /^(?:[0-9a-fA-F]{2}){32,100}$/;

/**
 * Whether a device token is an APNs device token (64–200 hex characters, even
 * length). Other `ios` tokens are WebSocket-only (PROTOCOL.md §7.3).
 */
export function isApnsDeviceToken(token: string): boolean {
  return APNS_TOKEN.test(token);
}

/** The `apns-collapse-id` for a collapse key (PROTOCOL.md §7.3). */
export function apnsCollapseId(collapseKey: string): string {
  return Buffer.byteLength(collapseKey, 'utf8') <= 64
    ? collapseKey
    : createHash('sha256').update(collapseKey, 'utf8').digest('hex');
}

/**
 * Builds the APNs request for a frame (PROTOCOL.md §7.3). Pure apart from the
 * random nonce used for encrypted payloads; exposed for contract tests.
 */
export function buildApnsRequest(
  device: DeviceRegistration,
  frame: NotificationFrame,
  context: PushContext,
  config: ApnsPayloadConfig,
): ApnsRequest {
  const background = config.mode === 'silent' || frame.notification === null;
  const headers: Record<string, string> = {
    'apns-topic': config.bundleId,
    'apns-push-type': background ? 'background' : 'alert',
    'apns-priority': !background && context.priority === 'high' ? '10' : '5',
    'apns-expiration':
      context.ttlSeconds === 0 ? '0' : String(Math.floor(frame.timestamp / 1000) + context.ttlSeconds),
  };
  if (context.collapseKey !== null) {
    headers['apns-collapse-id'] = apnsCollapseId(context.collapseKey);
  }
  const path = `/3/device/${encodeURIComponent(device.token)}`;

  if (background) {
    const payload = { aps: { 'content-available': 1 }, tp_wake: { message_id: frame.message_id } };
    return { path, headers, payload, body: JSON.stringify(payload), onSuccess: 'wakeup' };
  }

  let build: (f: PushFrame) => Record<string, unknown>;
  if (device.encryptionKey !== null) {
    const key = device.encryptionKey;
    const placeholder = config.encryptedAlert ?? { title: 'New notification' };
    build = (f) => ({
      aps: {
        alert: { title: placeholder.title, body: placeholder.body ?? '' },
        'mutable-content': 1,
      },
      tp_enc: sealPayload(key, JSON.stringify(f)),
    });
  } else {
    build = (f) => {
      const aps: Record<string, unknown> = {
        alert: { title: f.notification?.title ?? '', body: f.notification?.body ?? '' },
        sound: 'default',
      };
      if (f.collapse_key !== null) aps['thread-id'] = f.collapse_key;
      return { aps, tp: f };
    };
  }
  let payload: Record<string, unknown> = {};
  const fitted = fitPayload(
    frame,
    (f) => {
      payload = build(f);
      return JSON.stringify(payload);
    },
    PROTOCOL.PUSH_PAYLOAD_LIMIT_BYTES,
  );
  return {
    path,
    headers,
    payload,
    body: fitted.payload,
    onSuccess: fitted.level === 0 ? 'delivered' : 'wakeup',
  };
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** Creates an ES256 provider token for APNs. */
export function createApnsJwt(teamId: string, keyId: string, privateKey: KeyObject | string, issuedAtSeconds: number): string {
  const key = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey;
  const header = base64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const claims = base64url(JSON.stringify({ iss: teamId, iat: issuedAtSeconds }));
  const signingInput = `${header}.${claims}`;
  const signature = sign('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${base64url(signature)}`;
}

interface ApnsResponse {
  status: number;
  body: string;
}

/** APNs driver over HTTP/2 using Node's built-in `http2` module. */
export class ApnsDriver implements PushDriver {
  readonly name = 'apns';
  private readonly config: ApnsConfig;
  private readonly key: KeyObject;
  private readonly origin: string;
  private readonly timeoutMs: number;
  private session: ClientHttp2Session | null = null;
  private jwt: { token: string; createdAt: number } | null = null;

  constructor(config: ApnsConfig, private readonly now: () => number = Date.now) {
    for (const field of ['teamId', 'keyId', 'privateKey', 'bundleId'] as const) {
      if (!config[field]) throw new TypeError(`apns.${field} is required`);
    }
    this.config = config;
    this.key = createPrivateKey(config.privateKey);
    this.origin =
      config.endpoint ?? (config.environment === 'sandbox' ? SANDBOX_ORIGIN : PRODUCTION_ORIGIN);
    this.timeoutMs = config.requestTimeoutMs ?? 10_000;
  }

  supports(device: DeviceRegistration): boolean {
    return device.platform === 'ios' && isApnsDeviceToken(device.token);
  }

  async send(device: DeviceRegistration, frame: NotificationFrame, context: PushContext): Promise<DriverResult> {
    const request = buildApnsRequest(device, frame, context, this.config);
    let response: ApnsResponse;
    try {
      response = await this.post(request);
    } catch (error) {
      return { status: 'failed', reason: 'APNs request failed', error };
    }
    if (response.status === 200) {
      return { status: request.onSuccess };
    }
    const reason = this.reasonOf(response.body);
    if (response.status === 410 || GONE_REASONS.has(reason)) {
      return { status: 'gone', reason: reason || `APNs responded ${response.status}` };
    }
    if (TOKEN_REASONS.has(reason)) {
      this.jwt = null;
    }
    return { status: 'failed', reason: `APNs responded ${response.status}${reason ? ` (${reason})` : ''}` };
  }

  async close(): Promise<void> {
    const session = this.session;
    this.session = null;
    if (session === null || session.closed) return;
    await new Promise<void>((resolve) => {
      session.close(() => resolve());
    });
  }

  private reasonOf(body: string): string {
    try {
      const parsed = JSON.parse(body) as { reason?: unknown };
      return typeof parsed.reason === 'string' ? parsed.reason : '';
    } catch {
      return '';
    }
  }

  private providerToken(): string {
    const now = this.now();
    if (this.jwt === null || now - this.jwt.createdAt > JWT_REFRESH_MS) {
      this.jwt = {
        token: createApnsJwt(this.config.teamId, this.config.keyId, this.key, Math.floor(now / 1000)),
        createdAt: now,
      };
    }
    return this.jwt.token;
  }

  private getSession(): ClientHttp2Session {
    if (this.session !== null && !this.session.closed && !this.session.destroyed) {
      return this.session;
    }
    const session = connect(this.origin);
    const forget = (): void => {
      if (this.session === session) this.session = null;
    };
    session.on('error', forget);
    session.on('goaway', forget);
    session.on('close', forget);
    this.session = session;
    return session;
  }

  private post(request: ApnsRequest): Promise<ApnsResponse> {
    return new Promise<ApnsResponse>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void): void => {
        if (!settled) {
          settled = true;
          fn();
        }
      };
      const stream = this.getSession().request({
        ':method': 'POST',
        ':path': request.path,
        authorization: `bearer ${this.providerToken()}`,
        'content-type': 'application/json',
        ...request.headers,
      });
      let status = 0;
      let body = '';
      stream.setEncoding('utf8');
      stream.on('response', (headers) => {
        status = Number(headers[':status'] ?? 0);
      });
      stream.on('data', (chunk: string) => {
        body += chunk;
      });
      stream.on('end', () => finish(() => resolve({ status, body })));
      stream.on('error', (error) => finish(() => reject(error)));
      stream.setTimeout(this.timeoutMs, () => {
        stream.close(constants.NGHTTP2_CANCEL);
        finish(() => reject(new Error(`APNs request timed out after ${this.timeoutMs} ms`)));
      });
      stream.end(request.body);
    });
  }
}
