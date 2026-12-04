import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_ID_STORAGE_KEY, getOrCreateDeviceId, type KeyValueStorage } from '../src/device-id.js';

function mapStorage(): KeyValueStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
}

describe('getOrCreateDeviceId', () => {
  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('mints a web_ id once and then returns the stored one', () => {
    const storage = mapStorage();
    const id = getOrCreateDeviceId(storage);
    expect(id).toMatch(/^web_[0-9a-f-]{32,36}$/);
    expect(storage.map.get(DEVICE_ID_STORAGE_KEY)).toBe(id);
    expect(getOrCreateDeviceId(storage)).toBe(id);
  });

  it('defaults to localStorage', () => {
    const id = getOrCreateDeviceId();
    expect(localStorage.getItem(DEVICE_ID_STORAGE_KEY)).toBe(id);
    expect(getOrCreateDeviceId()).toBe(id);
  });

  it('honours a custom key', () => {
    const storage = mapStorage();
    const id = getOrCreateDeviceId(storage, 'my-app:device');
    expect(storage.map.get('my-app:device')).toBe(id);
    expect(storage.map.has(DEVICE_ID_STORAGE_KEY)).toBe(false);
  });

  it('still returns an id when storage throws or is missing', () => {
    const broken: KeyValueStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(getOrCreateDeviceId(broken)).toMatch(/^web_/);
    const a = getOrCreateDeviceId(null);
    const b = getOrCreateDeviceId(null);
    expect(a).toMatch(/^web_/);
    expect(a).not.toBe(b);
  });

  it('falls back to getRandomValues without randomUUID', () => {
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(171) });
    expect(getOrCreateDeviceId(null)).toBe(`web_${'ab'.repeat(16)}`);
  });
});
