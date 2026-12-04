import { describe, expect, it } from 'vitest';
import {
  handleNotificationClick,
  handlePush,
  notificationOptions,
  parsePushPayload,
  resolveClickUrl,
  SW_MESSAGE,
} from '../src/sw-handlers.js';
import { FakeSwScope, FakeWindowClient, frame } from './helpers.js';

describe('parsePushPayload', () => {
  it('accepts a NOTIFICATION frame', () => {
    const f = frame();
    expect(parsePushPayload(JSON.stringify(f))).toEqual(f);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty', ''],
    ['not JSON', '{oops'],
    ['JSON null', 'null'],
    ['an array', '[]'],
    ['another frame type', JSON.stringify({ type: 'PING' })],
    ['a missing message_id', JSON.stringify({ type: 'NOTIFICATION' })],
  ])('rejects %s', (_name, text) => {
    expect(parsePushPayload(text as string | null | undefined)).toBeNull();
  });
});

describe('notificationOptions', () => {
  it('maps the visible notification and keeps the frame for clicks', () => {
    const f = frame({ notification: { title: 'T', body: 'B', icon: '/i.png', click_action: '/x' } });
    const out = notificationOptions(f, { badge: '/badge.png' });
    expect(out).toEqual({
      title: 'T',
      options: {
        body: 'B',
        tag: f.message_id,
        renotify: false,
        timestamp: f.timestamp,
        icon: '/i.png',
        badge: '/badge.png',
        data: { frame: f },
      },
    });
  });

  it('tags by collapse_key so a burst replaces one notification', () => {
    const out = notificationOptions(frame({ collapse_key: 'chat:42', collapsed_count: 3 }));
    expect(out?.options['tag']).toBe('chat:42');
    expect(out?.options['renotify']).toBe(true);
    expect(out?.options).not.toHaveProperty('icon');
  });

  it('returns null for data-only frames', () => {
    expect(notificationOptions(frame({ notification: null }))).toBeNull();
  });
});

describe('resolveClickUrl', () => {
  const origin = 'https://app.example.com';
  it.each([
    [null, 'https://app.example.com/'],
    ['', 'https://app.example.com/'],
    ['/chat/42', 'https://app.example.com/chat/42'],
    ['chat/42?x=1', 'https://app.example.com/chat/42?x=1'],
    ['https://other.example.org/a', 'https://other.example.org/a'],
    ['http://localhost:3000/a', 'http://localhost:3000/a'],
    ['javascript:alert(1)', 'https://app.example.com/'],
    ['data:text/html,hi', 'https://app.example.com/'],
    ['mailto:a@example.com', 'https://app.example.com/'],
  ])('%s -> %s', (input, expected) => {
    expect(resolveClickUrl(input, origin)).toBe(expected);
  });
});

describe('handlePush', () => {
  it('shows the notification and forwards the frame to every window', async () => {
    const scope = new FakeSwScope();
    const a = new FakeWindowClient('https://app.example.com/a');
    const b = new FakeWindowClient('https://app.example.com/b', true, 'visible');
    scope.windows = [a, b];
    const f = frame();
    await handlePush(scope, JSON.stringify(f));
    expect(scope.shown).toHaveLength(1);
    expect(scope.shown[0]?.title).toBe('Hello');
    expect(a.messages).toEqual([{ type: SW_MESSAGE.PUSH, frame: f }]);
    expect(b.messages).toEqual([{ type: SW_MESSAGE.PUSH, frame: f }]);
  });

  it('ignores payloads that are not tingping frames', async () => {
    const scope = new FakeSwScope();
    scope.windows = [new FakeWindowClient('https://app.example.com/')];
    await handlePush(scope, 'hello');
    await handlePush(scope, null);
    expect(scope.shown).toEqual([]);
    expect(scope.windows[0]?.messages).toEqual([]);
  });

  it('data-only push with a visible window shows nothing', async () => {
    const scope = new FakeSwScope();
    const w = new FakeWindowClient('https://app.example.com/', false, 'visible');
    scope.windows = [w];
    await handlePush(scope, JSON.stringify(frame({ notification: null, data: { sync: true } })));
    expect(scope.shown).toEqual([]);
    expect(w.messages).toHaveLength(1);
  });

  it('data-only push with no visible window shows a quiet fallback', async () => {
    const scope = new FakeSwScope();
    scope.windows = [new FakeWindowClient('https://app.example.com/', false, 'hidden')];
    const f = frame({ notification: null });
    await handlePush(scope, JSON.stringify(f), { fallbackTitle: 'Synced' });
    expect(scope.shown).toEqual([{ title: 'Synced', options: { tag: 'tingping-data', silent: true, data: { frame: f } } }]);
  });

  it('data-only push with no windows at all uses the default fallback title', async () => {
    const scope = new FakeSwScope();
    await handlePush(scope, JSON.stringify(frame({ notification: null })));
    expect(scope.shown[0]?.title).toBe('New update');
  });
});

describe('handleNotificationClick', () => {
  it('focuses an open app window and posts the frame instead of reloading', async () => {
    const scope = new FakeSwScope();
    const other = new FakeWindowClient('https://elsewhere.example.org/');
    const first = new FakeWindowClient('https://app.example.com/inbox');
    const focused = new FakeWindowClient('https://app.example.com/settings', true);
    scope.windows = [other, first, focused];
    const f = frame({ notification: { title: 't', body: 'b', icon: null, click_action: '/chat/1' } });
    await handleNotificationClick(scope, { frame: f });
    expect(focused.messages).toEqual([{ type: SW_MESSAGE.CLICK, frame: f }]);
    expect(focused.focusCalls).toBe(1);
    expect(first.messages).toEqual([]);
    expect(other.messages).toEqual([]);
    expect(scope.opened).toEqual([]);
  });

  it('uses the first same-origin window when none is focused', async () => {
    const scope = new FakeSwScope();
    const first = new FakeWindowClient('https://app.example.com/a');
    const second = new FakeWindowClient('https://app.example.com/b');
    scope.windows = [first, second];
    await handleNotificationClick(scope, { frame: frame() });
    expect(first.focusCalls).toBe(1);
    expect(second.focusCalls).toBe(0);
  });

  it('opens click_action in a new window when the app is closed', async () => {
    const scope = new FakeSwScope();
    scope.windows = [new FakeWindowClient('not a url')];
    const f = frame({ notification: { title: 't', body: 'b', icon: null, click_action: '/chat/9' } });
    await handleNotificationClick(scope, { frame: f });
    expect(scope.opened).toEqual(['https://app.example.com/chat/9']);
  });

  it('opens the site root for unsafe or missing click actions', async () => {
    const scope = new FakeSwScope();
    await handleNotificationClick(scope, {
      frame: frame({ notification: { title: 't', body: 'b', icon: null, click_action: 'javascript:alert(1)' } }),
    });
    await handleNotificationClick(scope, null);
    await handleNotificationClick(scope, { unrelated: true });
    expect(scope.opened).toEqual(['https://app.example.com/', 'https://app.example.com/', 'https://app.example.com/']);
  });
});
