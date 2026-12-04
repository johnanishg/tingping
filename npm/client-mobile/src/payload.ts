import type { NotificationFrame } from '@tingping/client-core';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP = new Map([...ALPHABET].map((c, i) => [c, i]));

/** Standard (padded) base64 to bytes. React Native may lack `atob`, so this is self-contained. */
export function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  const clean = text.replace(/=+$/, '');
  if (clean.length % 4 === 1) throw new Error('invalid base64');
  const out = new Uint8Array(new ArrayBuffer(Math.floor((clean.length * 3) / 4)));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (const char of clean) {
    const value = LOOKUP.get(char);
    if (value === undefined) throw new Error('invalid base64');
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (buffer >> bits) & 0xff;
    }
  }
  return out;
}

function subtleCrypto(): SubtleCrypto {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (subtle === undefined) {
    throw new Error('WebCrypto (crypto.subtle) is not available; install a polyfill such as react-native-quick-crypto');
  }
  return subtle;
}

/**
 * Opens a sealed payload (PROTOCOL.md §7.6): base64(nonce[12] ‖ ciphertext ‖ tag[16])
 * under AES-256-GCM with the device's `encryption_key`. Throws when the key is wrong
 * or the data was altered.
 */
export async function openSealedFrame(encryptionKey: string, sealed: string): Promise<NotificationFrame> {
  const key = decodeBase64(encryptionKey);
  if (key.length !== 32) throw new Error('encryption key must be 32 bytes (base64)');
  const data = decodeBase64(sealed);
  if (data.length < 28) throw new Error('sealed payload is too short');
  const subtle = subtleCrypto();
  const cryptoKey = await subtle.importKey('raw', key, { name: 'AES-GCM' }, false, ['decrypt']);
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(0, 12) }, cryptoKey, data.subarray(12));
  return JSON.parse(new TextDecoder().decode(plain)) as NotificationFrame;
}

function isFrame(value: unknown): value is NotificationFrame {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'NOTIFICATION' &&
    typeof (value as { message_id?: unknown }).message_id === 'string'
  );
}

/**
 * Extracts the NOTIFICATION frame from an APNs payload (`userInfo`) delivered by your
 * push library: `tp` (alert pushes) or `tp_enc` (encrypted pushes, needs the key).
 * Returns null for background wake-ups (`tp_wake`) and pushes that are not tingping's.
 */
export async function frameFromPushPayload(payload: unknown, encryptionKey?: string | null): Promise<NotificationFrame | null> {
  if (typeof payload !== 'object' || payload === null) return null;
  const record = payload as { tp?: unknown; tp_enc?: unknown };
  let tp = record.tp;
  if (typeof tp === 'string') {
    try {
      tp = JSON.parse(tp) as unknown;
    } catch {
      return null;
    }
  }
  if (isFrame(tp)) return tp;
  if (typeof record.tp_enc === 'string') {
    if (!encryptionKey) throw new Error('received an encrypted tingping push but no encryptionKey was given');
    const frame = await openSealedFrame(encryptionKey, record.tp_enc);
    return isFrame(frame) ? frame : null;
  }
  return null;
}

/** A new random AES-256 key (base64) to register as `encryptionKey`. Share it with your Notification Service Extension. */
export function generateEncryptionKey(): string {
  const cryptoApi = (globalThis as { crypto?: { getRandomValues?: (b: Uint8Array) => Uint8Array } }).crypto;
  if (cryptoApi?.getRandomValues === undefined) {
    throw new Error('crypto.getRandomValues is not available; install react-native-get-random-values');
  }
  const bytes = cryptoApi.getRandomValues(new Uint8Array(32));
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += ALPHABET[(n >> 18) & 63]! + ALPHABET[(n >> 12) & 63]!;
    out += i + 1 < bytes.length ? ALPHABET[(n >> 6) & 63]! : '=';
    out += i + 2 < bytes.length ? ALPHABET[n & 63]! : '=';
  }
  return out;
}
