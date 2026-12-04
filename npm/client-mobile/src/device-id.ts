import { randomDeviceId, type Platform } from '@tingping/client-core';

/** AsyncStorage-compatible storage (`@react-native-async-storage/async-storage` fits). */
export interface AsyncKeyValueStorage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
}

export type PushTokenSource = () => Promise<string | null | undefined> | string | null | undefined;

export const DEVICE_ID_STORAGE_KEY = 'tingping:device_id';

/** Mirrors the server rule (PROTOCOL.md §7.3): 64–200 hex characters, even length. */
const APNS_TOKEN = /^(?:[0-9a-fA-F]{2}){32,100}$/;

export function isApnsDeviceToken(token: string): boolean {
  return APNS_TOKEN.test(token);
}

export interface ResolveDeviceIdOptions {
  platform: Platform;
  /** An id you manage yourself; used as is. */
  deviceId?: string;
  /** iOS: returns the APNs device token (hex) from your push library. */
  getPushToken?: PushTokenSource;
  /** Persists the generated id across launches. */
  storage?: AsyncKeyValueStorage;
  storageKey?: string;
}

export interface ResolvedDeviceId {
  deviceId: string;
  /** Where the id came from. Only `apns` devices can be woken by APNs. */
  source: 'explicit' | 'apns' | 'storage' | 'generated' | 'memory';
  /** Set when `getPushToken` failed or storage threw; the id still works. */
  error?: Error;
}

// One generated id per platform for the lifetime of the JS runtime when no storage is given.
const memoryIds = new Map<string, string>();
let warnedNoStorage = false;

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Picks the device `token` to register (PROTOCOL.md §4.1): an explicit id, else on
 * iOS the APNs device token, else a generated id persisted in `storage`.
 */
export async function resolveDeviceId(options: ResolveDeviceIdOptions): Promise<ResolvedDeviceId> {
  if (options.deviceId) return { deviceId: options.deviceId, source: 'explicit' };
  let error: Error | undefined;
  if (options.platform === 'ios' && options.getPushToken !== undefined) {
    try {
      const token = (await options.getPushToken())?.trim();
      if (token && isApnsDeviceToken(token)) return { deviceId: token, source: 'apns' };
      if (token) error = new Error('getPushToken() did not return an APNs device token (64–200 hex characters)');
    } catch (e) {
      error = asError(e);
    }
  }
  const key = options.storageKey ?? DEVICE_ID_STORAGE_KEY;
  const withError = (result: ResolvedDeviceId): ResolvedDeviceId => (error === undefined ? result : { ...result, error });
  if (options.storage !== undefined) {
    try {
      const existing = await options.storage.getItem(key);
      if (existing) return withError({ deviceId: existing, source: 'storage' });
      const id = randomDeviceId(options.platform);
      await options.storage.setItem(key, id);
      return withError({ deviceId: id, source: 'generated' });
    } catch (e) {
      error ??= asError(e);
    }
  }
  if (options.storage === undefined && !warnedNoStorage) {
    warnedNoStorage = true;
    console.warn(
      '[tingping] no `storage` given: the generated device id changes on every app launch. ' +
        'Pass AsyncStorage (or your own deviceId) so the device keeps one registration.',
    );
  }
  let id = memoryIds.get(options.platform);
  if (id === undefined) {
    id = randomDeviceId(options.platform);
    memoryIds.set(options.platform, id);
  }
  return withError({ deviceId: id, source: 'memory' });
}
