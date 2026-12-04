import { createHmac, timingSafeEqual } from 'node:crypto';
import { TingPingError } from './errors.js';
import { PROTOCOL } from './types.js';

/**
 * HMAC-SHA256 producer authentication (PROTOCOL.md §3.1).
 *
 *   signature = lowercase_hex(HMAC_SHA256(UTF8(secret), UTF8(timestamp + "." + body)))
 */
export function computeSignature(secret: string, timestamp: string, body: string | Uint8Array): string {
  const hmac = createHmac('sha256', Buffer.from(secret, 'utf8'));
  hmac.update(Buffer.from(`${timestamp}.`, 'utf8'));
  hmac.update(typeof body === 'string' ? Buffer.from(body, 'utf8') : body);
  return hmac.digest('hex');
}

export type HeaderBag = Record<string, string | string[] | undefined>;

/** Case-insensitive single-value header lookup. */
export function getHeader(headers: HeaderBag, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) {
      const single = Array.isArray(value) ? value[0] : value;
      return single === undefined || single === '' ? undefined : single;
    }
  }
  return undefined;
}

export type SecretResolver = (
  apiKey: string,
) => string | null | undefined | Promise<string | null | undefined>;

export interface VerifyRequestOptions {
  headers: HeaderBag;
  rawBody: Uint8Array;
  resolveSecret: SecretResolver;
  now: number;
  toleranceMs?: number;
}

const TIMESTAMP_PATTERN = /^[0-9]{1,16}$/;
const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Verifies a signed producer request, applying the checks in the normative order
 * of PROTOCOL.md §3.1 (steps 2–6). Returns the authenticated API key.
 */
export async function verifySignedRequest(options: VerifyRequestOptions): Promise<{ apiKey: string }> {
  const apiKey = getHeader(options.headers, 'x-api-key');
  const timestamp = getHeader(options.headers, 'x-timestamp');
  const signature = getHeader(options.headers, 'x-signature');
  if (apiKey === undefined || timestamp === undefined || signature === undefined) {
    throw new TingPingError(
      401,
      'MISSING_AUTH_HEADERS',
      'X-API-Key, X-Timestamp and X-Signature headers are required',
    );
  }
  if (!TIMESTAMP_PATTERN.test(timestamp)) {
    throw new TingPingError(401, 'INVALID_TIMESTAMP', 'X-Timestamp must be integer epoch milliseconds');
  }
  const tolerance = options.toleranceMs ?? PROTOCOL.TIMESTAMP_TOLERANCE_MS;
  if (Math.abs(options.now - Number(timestamp)) > tolerance) {
    throw new TingPingError(
      401,
      'TIMESTAMP_OUT_OF_WINDOW',
      `X-Timestamp is more than ${tolerance} ms away from server time`,
    );
  }
  const secret = await options.resolveSecret(apiKey);
  if (secret === undefined || secret === null || secret === '') {
    throw new TingPingError(401, 'UNKNOWN_API_KEY', 'unknown X-API-Key');
  }
  const received = signature.toLowerCase();
  const expected = computeSignature(secret, timestamp, options.rawBody);
  if (
    !SIGNATURE_PATTERN.test(received) ||
    !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(received, 'hex'))
  ) {
    throw new TingPingError(401, 'INVALID_SIGNATURE', 'X-Signature does not match the request body');
  }
  return { apiKey };
}
