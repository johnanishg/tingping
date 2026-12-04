import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM sealing for relay transports (PROTOCOL.md §7.7).
 *
 *   sealed = base64(nonce[12] || ciphertext || tag[16])
 *
 * The layout equals CryptoKit's `AES.GCM.SealedBox.combined`, so an iOS
 * Notification Service Extension can open it with `AES.GCM.open`.
 */

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

function decodeKey(keyBase64: string): Buffer {
  const key = Buffer.from(keyBase64, 'base64');
  if (key.length !== 32) {
    throw new RangeError('encryption key must decode to exactly 32 bytes');
  }
  return key;
}

/** Generates a new random device encryption key (standard base64, 32 bytes). */
export function generateEncryptionKey(): string {
  return randomBytes(32).toString('base64');
}

export function sealPayload(
  keyBase64: string,
  plaintext: string,
  nonce: Uint8Array = randomBytes(NONCE_BYTES),
): string {
  if (nonce.length !== NONCE_BYTES) {
    throw new RangeError('nonce must be 12 bytes');
  }
  const cipher = createCipheriv('aes-256-gcm', decodeKey(keyBase64), nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from(nonce), ciphertext, cipher.getAuthTag()]).toString('base64');
}

export function openPayload(keyBase64: string, sealed: string): string {
  const raw = Buffer.from(sealed, 'base64');
  if (raw.length < NONCE_BYTES + TAG_BYTES) {
    throw new RangeError('sealed payload is too short');
  }
  const nonce = raw.subarray(0, NONCE_BYTES);
  const tag = raw.subarray(raw.length - TAG_BYTES);
  const ciphertext = raw.subarray(NONCE_BYTES, raw.length - TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', decodeKey(keyBase64), nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
