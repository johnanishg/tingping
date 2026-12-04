/**
 * A random device id such as `web_6f1c…` or `android_6f1c…`: a UUID when
 * `crypto.randomUUID` exists, else 32 hex characters from `getRandomValues`
 * (React Native without a crypto polyfill falls back to `Math.random`).
 */
export function randomDeviceId(prefix: string): string {
  const cryptoApi = (globalThis as { crypto?: Partial<Crypto> }).crypto;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') return `${prefix}_${cryptoApi.randomUUID()}`;
  const bytes = new Uint8Array(16);
  if (cryptoApi !== undefined && typeof cryptoApi.getRandomValues === 'function') cryptoApi.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
