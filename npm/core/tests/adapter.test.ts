import { describe, expect, it } from 'vitest';
import { IdempotencyCache, InMemoryOfflineStore, InMemoryStorageAdapter, type NotificationFrame } from '../src/index.js';
import { adapterConformanceCases } from '../src/testing.js';

describe('InMemoryStorageAdapter conformance', () => {
  for (const testCase of adapterConformanceCases(() => new InMemoryStorageAdapter())) {
    it(testCase.name, testCase.run);
  }
});

function frame(id: string): NotificationFrame {
  return {
    type: 'NOTIFICATION',
    message_id: id,
    event_id: id,
    collapse_key: null,
    collapsed_count: 1,
    notification: null,
    data: { id },
    timestamp: 0,
  };
}

describe('InMemoryOfflineStore', () => {
  it('lists frames in FIFO order and removes acknowledged ones', async () => {
    const store = new InMemoryOfflineStore();
    for (const id of ['a', 'b', 'c']) await store.append('dev', { messageId: id, frame: frame(id), expiresAt: 100 });
    expect((await store.list('dev', 0)).map((f) => f.messageId)).toEqual(['a', 'b', 'c']);
    expect(await store.remove('dev', 'b')).toBe(true);
    expect(await store.remove('dev', 'b')).toBe(false);
    expect(await store.remove('other', 'a')).toBe(false);
    expect((await store.list('dev', 0)).map((f) => f.messageId)).toEqual(['a', 'c']);
  });

  it('re-appending a message id moves it to the end instead of duplicating it', async () => {
    const store = new InMemoryOfflineStore();
    await store.append('dev', { messageId: 'a', frame: frame('a'), expiresAt: 100 });
    await store.append('dev', { messageId: 'b', frame: frame('b'), expiresAt: 100 });
    await store.append('dev', { messageId: 'a', frame: frame('a'), expiresAt: 200 });
    expect((await store.list('dev', 0)).map((f) => [f.messageId, f.expiresAt])).toEqual([
      ['b', 100],
      ['a', 200],
    ]);
  });

  it('drops expired frames on list and purge', async () => {
    const store = new InMemoryOfflineStore();
    await store.append('d1', { messageId: 'old', frame: frame('old'), expiresAt: 10 });
    await store.append('d1', { messageId: 'new', frame: frame('new'), expiresAt: 30 });
    await store.append('d2', { messageId: 'old2', frame: frame('old2'), expiresAt: 10 });
    expect((await store.list('d1', 10)).map((f) => f.messageId)).toEqual(['new']);
    expect(await store.purgeExpired(10)).toBe(1);
    expect(await store.count()).toBe(1);
    expect(await store.purgeExpired(30)).toBe(1);
    expect(await store.count()).toBe(0);
  });

  it('evicts the oldest frames beyond the cap and clears a device', async () => {
    const store = new InMemoryOfflineStore({ maxPerDevice: 2 });
    for (const id of ['a', 'b', 'c']) await store.append('dev', { messageId: id, frame: frame(id), expiresAt: 100 });
    expect((await store.list('dev', 0)).map((f) => f.messageId)).toEqual(['b', 'c']);
    await store.clear('dev');
    expect(await store.list('dev', 0)).toEqual([]);
  });

  it('returns copies', async () => {
    const store = new InMemoryOfflineStore();
    await store.append('dev', { messageId: 'a', frame: frame('a'), expiresAt: 100 });
    const [entry] = await store.list('dev', 0);
    entry!.expiresAt = 0;
    expect((await store.list('dev', 0))[0]?.expiresAt).toBe(100);
  });

  it('rejects an invalid cap', () => {
    expect(() => new InMemoryOfflineStore({ maxPerDevice: 0 })).toThrow(RangeError);
  });
});

describe('IdempotencyCache', () => {
  it('detects repeats within the window and forgets them after', () => {
    const cache = new IdempotencyCache(1000, 10);
    expect(cache.checkAndRemember('k', 0)).toBe(false);
    expect(cache.checkAndRemember('k', 999)).toBe(true);
    expect(cache.checkAndRemember('k', 1000)).toBe(false);
  });

  it('evicts the oldest entries beyond the size cap', () => {
    const cache = new IdempotencyCache(60_000, 2);
    cache.checkAndRemember('a', 0);
    cache.checkAndRemember('b', 1);
    cache.checkAndRemember('c', 2);
    expect(cache.size).toBe(2);
    expect(cache.checkAndRemember('a', 3)).toBe(false);
    expect(cache.checkAndRemember('c', 4)).toBe(true);
  });

  it('purges expired entries as time passes', () => {
    const cache = new IdempotencyCache(100, 1000);
    for (let i = 0; i < 50; i += 1) cache.checkAndRemember(`k${i}`, i);
    cache.checkAndRemember('late', 500);
    expect(cache.size).toBe(1);
  });
});
