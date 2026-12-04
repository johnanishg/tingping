import { createHmac } from 'node:crypto';

/**
 * HMAC-SHA256 request signing (PROTOCOL.md §3.1):
 *
 *   X-Signature = lowercase_hex(HMAC_SHA256(UTF8(secret), UTF8(X-Timestamp + "." + body)))
 */
export function computeSignature(secret: string, timestamp: string, body: string | Uint8Array): string {
  const hmac = createHmac('sha256', Buffer.from(secret, 'utf8'));
  hmac.update(Buffer.from(`${timestamp}.`, 'utf8'));
  hmac.update(typeof body === 'string' ? Buffer.from(body, 'utf8') : body);
  return hmac.digest('hex');
}

export interface SignedHeaders {
  'x-api-key': string;
  'x-timestamp': string;
  'x-signature': string;
}

/** Produces the three authentication headers for one attempt, with a fresh timestamp. */
export function signRequest(apiKey: string, apiSecret: string, body: string, nowMs: number): SignedHeaders {
  const timestamp = String(Math.floor(nowMs));
  return {
    'x-api-key': apiKey,
    'x-timestamp': timestamp,
    'x-signature': computeSignature(apiSecret, timestamp, body),
  };
}
