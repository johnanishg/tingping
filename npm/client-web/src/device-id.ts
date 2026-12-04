import { randomDeviceId } from '@tingping/client-core';

/** Minimal synchronous key/value storage (`localStorage` fits). */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const DEVICE_ID_STORAGE_KEY = 'tingping:device_id';

function defaultStorage(): KeyValueStorage | null {
  try {
    const storage = (globalThis as { localStorage?: KeyValueStorage }).localStorage;
    return storage ?? null;
  } catch {
    // Accessing localStorage throws in some privacy modes.
    return null;
  }
}

/**
 * Returns this browser's stable device id, creating and persisting one on first
 * use. The id is the device `token` registered with tingping and the WebSocket
 * `device_id`; every tab of the browser shares it.
 */
export function getOrCreateDeviceId(
  storage: KeyValueStorage | null = defaultStorage(),
  key: string = DEVICE_ID_STORAGE_KEY,
): string {
  try {
    const existing = storage?.getItem(key);
    if (existing) return existing;
  } catch {
    // Fall through and mint a new id.
  }
  const id = randomDeviceId('web');
  try {
    storage?.setItem(key, id);
  } catch {
    // Quota or privacy mode: the id still works for this page's lifetime.
  }
  return id;
}
