// @vitest-environment node
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { beforeAll, describe, expect, it } from 'vitest';
import { SW_MESSAGE } from '../src/sw-handlers.js';
import { frame } from './helpers.js';

/** Bundles src/sw.ts exactly like scripts/build-sw.mjs and runs it in a fake ServiceWorkerGlobalScope. */
let code = '';
beforeAll(async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/sw.ts', import.meta.url))],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    write: false,
    logLevel: 'silent',
  });
  code = result.outputFiles[0]?.text ?? '';
});

type Listener = (event: unknown) => void;

function boot(options?: Record<string, unknown>) {
  const listeners = new Map<string, Listener>();
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const posted: unknown[] = [];
  const windows: { url: string; focused: boolean; postMessage(m: unknown): void; focus(): Promise<void> }[] = [];
  const self: Record<string, unknown> = {
    TINGPING_SW_OPTIONS: options,
    location: { origin: 'https://app.example.com' },
    registration: {
      showNotification: async (title: string, opts: Record<string, unknown>) => void shown.push({ title, options: opts }),
    },
    clients: {
      matchAll: async () => windows,
      openWindow: async (url: string) => void opened.push(url),
    },
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
  };
  runInNewContext(code, { self, URL, JSON, Promise, console });

  async function fire(type: string, event: Record<string, unknown>): Promise<void> {
    let waited: Promise<unknown> = Promise.resolve();
    listeners.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => (waited = p) });
    await waited;
  }
  return { listeners, shown, opened, posted, windows, fire };
}

describe('built service worker', () => {
  it('is a standalone script with no imports or exports', () => {
    expect(code.length).toBeGreaterThan(0);
    expect(code).not.toMatch(/^\s*(import|export)\s/m);
    expect(code).not.toMatch(/require\(/);
  });

  it('registers push and notificationclick listeners', () => {
    const sw = boot();
    expect([...sw.listeners.keys()].sort()).toEqual(['notificationclick', 'push']);
  });

  it('shows a notification for a push', async () => {
    const sw = boot({ badge: '/b.png' });
    const f = frame();
    await sw.fire('push', { data: { text: () => JSON.stringify(f) } });
    expect(sw.shown).toHaveLength(1);
    expect(sw.shown[0]?.title).toBe('Hello');
    expect(sw.shown[0]?.options['badge']).toBe('/b.png');
  });

  it('ignores a push without data', async () => {
    const sw = boot();
    await sw.fire('push', { data: null });
    expect(sw.shown).toEqual([]);
  });

  it('closes the notification and opens or focuses the app on click', async () => {
    const sw = boot();
    let closed = 0;
    const f = frame({ notification: { title: 't', body: 'b', icon: null, click_action: '/chat/7' } });
    await sw.fire('notificationclick', { notification: { data: { frame: f }, close: () => (closed += 1) } });
    expect(closed).toBe(1);
    expect(sw.opened).toEqual(['https://app.example.com/chat/7']);

    const messages: unknown[] = [];
    sw.windows.push({ url: 'https://app.example.com/', focused: false, postMessage: (m) => messages.push(m), focus: async () => {} });
    await sw.fire('notificationclick', { notification: { data: { frame: f }, close: () => (closed += 1) } });
    expect(messages).toEqual([{ type: SW_MESSAGE.CLICK, frame: f }]);
    expect(sw.opened).toHaveLength(1);
  });
});
