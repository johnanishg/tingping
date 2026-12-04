import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_ID_STORAGE_KEY, isApnsDeviceToken, resolveDeviceId } from '../src/device-id.js';
import { loadContract } from '../../test-utils/contract.js';
import { APNS_TOKEN, memoryStorage } from './helpers.js';

afterEach(() => vi.restoreAllMocks());

describe('isApnsDeviceToken (shared contract with the server)', () => {
  const fixture = loadContract<{ token_support: { name: string; token: string; supported: boolean }[] }>('apns_requests.json');
  it.each(fixture.token_support)('$name', (c) => {
    expect(isApnsDeviceToken(c.token)).toBe(c.supported);
  });
});

describe('resolveDeviceId', () => {
  it('uses an explicit id as is', async () => {
    const getPushToken = vi.fn(async () => APNS_TOKEN);
    await expect(resolveDeviceId({ platform: 'ios', deviceId: 'mine', getPushToken })).resolves.toEqual({
      deviceId: 'mine',
      source: 'explicit',
    });
    expect(getPushToken).not.toHaveBeenCalled();
  });

  it('uses the APNs token on iOS', async () => {
    const storage = memoryStorage();
    await expect(resolveDeviceId({ platform: 'ios', getPushToken: () => ` ${APNS_TOKEN}\n`, storage })).resolves.toEqual({
      deviceId: APNS_TOKEN,
      source: 'apns',
    });
    expect(storage.map.size).toBe(0);
  });

  it('ignores getPushToken on Android', async () => {
    const getPushToken = vi.fn(async () => APNS_TOKEN);
    const result = await resolveDeviceId({ platform: 'android', getPushToken, storage: memoryStorage() });
    expect(result.source).toBe('generated');
    expect(result.deviceId).toMatch(/^android_/);
    expect(getPushToken).not.toHaveBeenCalled();
  });

  it('generates, stores and then reuses an id', async () => {
    const storage = memoryStorage();
    const first = await resolveDeviceId({ platform: 'android', storage });
    expect(first.source).toBe('generated');
    expect(storage.map.get(DEVICE_ID_STORAGE_KEY)).toBe(first.deviceId);
    await expect(resolveDeviceId({ platform: 'android', storage })).resolves.toEqual({
      deviceId: first.deviceId,
      source: 'storage',
    });
  });

  it('honours a custom storage key and synchronous storage', async () => {
    const map = new Map<string, string>();
    const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
    const result = await resolveDeviceId({ platform: 'android', storage, storageKey: 'app:dev' });
    expect(map.get('app:dev')).toBe(result.deviceId);
  });

  it('falls back to a generated id when the push token is unavailable, reporting why', async () => {
    const storage = memoryStorage();
    const failed = await resolveDeviceId({
      platform: 'ios',
      getPushToken: async () => {
        throw new Error('permission denied');
      },
      storage,
    });
    expect(failed.source).toBe('generated');
    expect(failed.deviceId).toMatch(/^ios_/);
    expect(failed.error?.message).toBe('permission denied');

    const expoStyle = await resolveDeviceId({ platform: 'ios', getPushToken: () => 'ExponentPushToken[abc]', storage });
    expect(expoStyle).toMatchObject({ deviceId: failed.deviceId, source: 'storage' });
    expect(expoStyle.error?.message).toMatch(/APNs device token/);

    await expect(resolveDeviceId({ platform: 'ios', getPushToken: () => null, storage })).resolves.toEqual({
      deviceId: failed.deviceId,
      source: 'storage',
    });
  });

  it('keeps one in-memory id per platform without storage and warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const a = await resolveDeviceId({ platform: 'android' });
    const b = await resolveDeviceId({ platform: 'android' });
    const c = await resolveDeviceId({ platform: 'ios' });
    expect(a).toEqual({ deviceId: b.deviceId, source: 'memory' });
    expect(c.deviceId).toMatch(/^ios_/);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('survives storage that throws', async () => {
    const storage = {
      getItem: async () => {
        throw new Error('disk full');
      },
      setItem: async () => undefined,
    };
    const result = await resolveDeviceId({ platform: 'android', storage });
    expect(result.source).toBe('memory');
    expect(result.error?.message).toBe('disk full');
  });
});
