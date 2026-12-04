import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomDeviceId } from '../src/index.js';

describe('randomDeviceId', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses randomUUID when available', () => {
    const id = randomDeviceId('web');
    expect(id).toMatch(/^web_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(randomDeviceId('web')).not.toBe(id);
  });

  it('falls back to getRandomValues', () => {
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(171) });
    expect(randomDeviceId('android')).toBe(`android_${'ab'.repeat(16)}`);
  });

  it('falls back to Math.random without any crypto', () => {
    vi.stubGlobal('crypto', undefined);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(randomDeviceId('ios')).toBe(`ios_${'80'.repeat(16)}`);
    vi.restoreAllMocks();
  });
});
