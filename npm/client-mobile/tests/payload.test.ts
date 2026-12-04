import { describe, expect, it, vi } from 'vitest';
import { decodeBase64, frameFromPushPayload, generateEncryptionKey, openSealedFrame } from '../src/payload.js';
import { loadContract } from '../../test-utils/contract.js';
import { frame } from './helpers.js';

interface EncryptionVector {
  name: string;
  key: string;
  nonce_hex: string;
  plaintext: string;
  sealed: string;
}
const vectors = loadContract<EncryptionVector[]>('encryption_vectors.json');

describe('decodeBase64', () => {
  it.each(['', 'Zg==', 'Zm8=', 'Zm9v', 'Zm9vYg', '////', '+/+/', 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='])('%s', (text) => {
    expect(Buffer.from(decodeBase64(text)).toString('base64')).toBe(Buffer.from(text, 'base64').toString('base64'));
  });

  it('rejects invalid input', () => {
    expect(() => decodeBase64('ab-_')).toThrow(/invalid base64/);
    expect(() => decodeBase64('abcde')).toThrow(/invalid base64/);
  });
});

describe('openSealedFrame (contract vectors)', () => {
  const frames = vectors.filter((v) => v.plaintext.startsWith('{"type":"NOTIFICATION"'));
  it('has notification vectors to check', () => expect(frames.length).toBeGreaterThan(0));

  it.each(frames)('$name', async (v) => {
    await expect(openSealedFrame(v.key, v.sealed)).resolves.toEqual(JSON.parse(v.plaintext));
  });

  it('rejects a wrong key and tampered data', async () => {
    const v = frames[0]!;
    const wrongKey = Buffer.alloc(32, 7).toString('base64');
    await expect(openSealedFrame(wrongKey, v.sealed)).rejects.toThrow();
    const bytes = Buffer.from(v.sealed, 'base64');
    bytes[20] = (bytes[20] ?? 0) ^ 1;
    await expect(openSealedFrame(v.key, bytes.toString('base64'))).rejects.toThrow();
  });

  it('validates sizes', async () => {
    await expect(openSealedFrame(Buffer.alloc(16).toString('base64'), vectors[0]!.sealed)).rejects.toThrow(/32 bytes/);
    await expect(openSealedFrame(vectors[0]!.key, Buffer.alloc(27).toString('base64'))).rejects.toThrow(/too short/);
  });

  it('explains a missing WebCrypto', async () => {
    vi.stubGlobal('crypto', {});
    try {
      await expect(openSealedFrame(vectors[0]!.key, vectors[0]!.sealed)).rejects.toThrow(/react-native-quick-crypto/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('frameFromPushPayload', () => {
  const f = frame();

  it('reads tp as an object or a JSON string', async () => {
    await expect(frameFromPushPayload({ aps: {}, tp: f })).resolves.toEqual(f);
    await expect(frameFromPushPayload({ aps: {}, tp: JSON.stringify(f) })).resolves.toEqual(f);
  });

  it('decrypts tp_enc with the key', async () => {
    const v = vectors.find((x) => x.plaintext.startsWith('{"type":"NOTIFICATION"'))!;
    await expect(frameFromPushPayload({ aps: { 'mutable-content': 1 }, tp_enc: v.sealed }, v.key)).resolves.toEqual(
      JSON.parse(v.plaintext),
    );
    await expect(frameFromPushPayload({ tp_enc: v.sealed })).rejects.toThrow(/no encryptionKey/);
  });

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['a wake-up', { aps: { 'content-available': 1 }, tp_wake: { message_id: 'msg_1' } }],
    ['another provider', { aps: { alert: 'hi' } }],
    ['bad JSON in tp', { tp: '{nope' }],
    ['a non-frame tp', { tp: { type: 'PING' } }],
  ])('returns null for %s', async (_name, payload) => {
    await expect(frameFromPushPayload(payload)).resolves.toBeNull();
  });
});

describe('generateEncryptionKey', () => {
  it('returns 32 random bytes in standard base64', async () => {
    const key = generateEncryptionKey();
    expect(key).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(Buffer.from(key, 'base64')).toHaveLength(32);
    expect(generateEncryptionKey()).not.toBe(key);
    expect(decodeBase64(key)).toEqual(new Uint8Array(Buffer.from(key, 'base64')));
  });

  it('round-trips with the server sealing implementation', async () => {
    const { sealPayload } = await import('@tingping/core');
    const key = generateEncryptionKey();
    const f = frame({ notification: { title: 'Secure', body: 'x', icon: null, click_action: null } });
    await expect(openSealedFrame(key, sealPayload(key, JSON.stringify(f)))).resolves.toEqual(f);
  });

  it('explains a missing getRandomValues', () => {
    vi.stubGlobal('crypto', {});
    try {
      expect(() => generateEncryptionKey()).toThrow(/react-native-get-random-values/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
