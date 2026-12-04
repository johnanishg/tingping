import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeSignature,
  openSqlite,
  ProducerClosedError,
  TingPingProducer,
  type OutboxRow,
  type TingPingProducerOptions,
} from '../src/index.js';

interface Call {
  url: string;
  headers: Record<string, string>;
  body: string;
}

type Responder = (call: Call) => Response | Promise<Response> | Error;

/** A scripted fetch: each call takes the next responder; the last one repeats. */
function scriptedFetch(responders: Responder[]): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      url: String(url),
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      body: String(init?.body),
    };
    calls.push(call);
    const responder = responders[Math.min(calls.length - 1, responders.length - 1)]!;
    const result = await responder(call);
    if (result instanceof Error) throw result;
    return result;
  };
  return { fetch: impl as typeof fetch, calls };
}

const accepted = (): Response =>
  new Response(JSON.stringify({ status: 'accepted' }), { status: 202, headers: { 'content-type': 'application/json' } });
const status = (code: number, headers: Record<string, string> = {}, body = ''): Response => new Response(body, { status: code, headers });
const offline = (): Error => new TypeError('fetch failed');

let dir: string;
let producer: TingPingProducer | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tingping-producer-'));
});

afterEach(async () => {
  vi.useRealTimers();
  await producer?.close();
  producer = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function make(options: Partial<TingPingProducerOptions> & { fetch: typeof fetch }): TingPingProducer {
  producer = new TingPingProducer({
    endpoint: 'https://api.example.com/tingping/dispatch',
    apiKey: 'tp_live_agent_01',
    apiSecret: 'secret',
    sqlitePath: join(dir, 'outbox.db'),
    random: () => 0.5,
    ...options,
  });
  return producer;
}

describe('TingPingProducer', () => {
  it('persists to SQLite before any network I/O', () => {
    const { fetch, calls } = scriptedFetch([() => new Promise<Response>(() => undefined)]);
    const p = make({ fetch });
    const eventId = p.send({ tenantId: 'comp_99', title: 'New Sales Invoice', data: { route: '/vouchers/1042' } });
    expect(eventId).toMatch(/^evt_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(calls).toHaveLength(0);
    const db = openSqlite(join(dir, 'outbox.db'));
    const row = db.prepare('SELECT event_id, status, attempts, body FROM tingping_outbox').get() as Record<string, unknown>;
    db.close();
    expect(row).toMatchObject({ event_id: eventId, status: 'pending', attempts: 0 });
    expect(JSON.parse(String(row['body']))).toMatchObject({ id: eventId, target: { tenant_id: 'comp_99' } });
  });

  it('signs every attempt with a fresh timestamp over the exact stored body', async () => {
    let clock = 1_735_689_600_000;
    const { fetch, calls } = scriptedFetch([() => status(503), accepted]);
    vi.useFakeTimers({ now: clock });
    const p = make({ fetch, now: () => clock });
    p.send({ userId: 'u', title: 'hi' });
    await vi.advanceTimersByTimeAsync(0);
    clock += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.headers['x-api-key']).toBe('tp_live_agent_01');
      expect(call.headers['x-signature']).toBe(computeSignature('secret', call.headers['x-timestamp']!, call.body));
      expect(call.headers['user-agent']).toMatch(/^tingping-producer-node\//);
    }
    expect(calls[0]!.headers['x-timestamp']).not.toBe(calls[1]!.headers['x-timestamp']);
    expect(calls[0]!.body).toBe(calls[1]!.body);
    expect(p.stats()).toEqual({ pending: 0, dead: 0 });
  });

  it('retries while offline with jittered exponential backoff, then flushes in order', async () => {
    vi.useFakeTimers({ now: 0 });
    let online = false;
    const delivered: string[] = [];
    const delays: number[] = [];
    const { fetch, calls } = scriptedFetch([(call) => (online ? accepted() : offline())]);
    const p = make({
      fetch,
      onDelivered: (id) => delivered.push(id),
      onRetry: (_row, _reason, delay) => delays.push(delay),
    });
    const ids = ['a', 'b', 'c'].map((id) => p.send({ id: `evt_${id}`, userId: 'u', title: id }));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);
    expect(delays).toEqual([1000, 2000, 4000, 8000]);
    // Head-of-line blocking: only the first event has been attempted.
    expect(new Set(calls.map((c) => JSON.parse(c.body).id))).toEqual(new Set(['evt_a']));
    online = true;
    await vi.advanceTimersByTimeAsync(8000);
    expect(delivered).toEqual(ids);
    expect(p.stats().pending).toBe(0);
  });

  it('caps the backoff at 60 s and honours Retry-After', async () => {
    vi.useFakeTimers({ now: 0 });
    const delays: number[] = [];
    const { fetch } = scriptedFetch([() => status(429, { 'retry-after': '30' })]);
    const p = make({ fetch, onRetry: (_r, _reason, d) => delays.push(d) });
    p.send({ userId: 'u', title: 'x' });
    await vi.advanceTimersByTimeAsync(0);
    expect(delays).toEqual([30_000]);
    for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(60_000);
    expect(Math.max(...delays)).toBe(60_000);
  });

  it('dead-letters permanent failures and keeps delivering later events', async () => {
    const dead: Array<{ row: OutboxRow; reason: string }> = [];
    const delivered: string[] = [];
    const { fetch } = scriptedFetch([
      () => status(400, {}, JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'bad' } })),
      accepted,
    ]);
    const p = make({ fetch, onDeadLetter: (row, reason) => dead.push({ row, reason }), onDelivered: (id) => delivered.push(id) });
    p.send({ id: 'evt_bad', userId: 'u', title: 'x' });
    p.send({ id: 'evt_good', userId: 'u', title: 'y' });
    expect(await p.flush(2000)).toBe(true);
    expect(dead.map((d) => [d.row.eventId, d.reason])).toEqual([['evt_bad', 'HTTP 400 VALIDATION_ERROR']]);
    expect(delivered).toEqual(['evt_good']);
    expect(p.stats()).toEqual({ pending: 0, dead: 1 });
    expect(p.deadLetters()[0]).toMatchObject({ eventId: 'evt_bad', status: 'dead', attempts: 1 });
  });

  it('retries 401 (clock skew / rotated secret) instead of dead-lettering', async () => {
    vi.useFakeTimers({ now: 0 });
    const { fetch, calls } = scriptedFetch([() => status(401), accepted]);
    const p = make({ fetch });
    p.send({ userId: 'u', title: 'x' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
    expect(p.stats()).toEqual({ pending: 0, dead: 0 });
  });

  it('dead-letters after maxAttempts and can re-queue dead letters', async () => {
    vi.useFakeTimers({ now: 0 });
    let fail = true;
    const { fetch } = scriptedFetch([() => (fail ? status(500) : accepted())]);
    const p = make({ fetch, maxAttempts: 2 });
    p.send({ id: 'evt_1', userId: 'u', title: 'x' });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(p.stats()).toEqual({ pending: 0, dead: 1 });
    fail = false;
    expect(p.retryDeadLetters()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(p.stats()).toEqual({ pending: 0, dead: 0 });
  });

  it('times out hung requests and retries them', async () => {
    let first = true;
    const { fetch, calls } = scriptedFetch([
      (call) => {
        if (!first) return accepted();
        first = false;
        return new Promise<Response>((_resolve, reject) => {
          // Reject when the producer aborts the request.
          setTimeout(() => reject(new DOMException('aborted', 'AbortError')), 60);
          void call;
        });
      },
    ]);
    const reasons: string[] = [];
    const p = make({ fetch, requestTimeoutMs: 20, backoff: { initialMs: 10 }, onRetry: (_r, reason) => reasons.push(reason) });
    p.send({ userId: 'u', title: 'x' });
    expect(await p.flush(2000)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(reasons).toEqual(['timed out after 20 ms']);
  });

  it('survives a restart: events written by one producer are sent by the next', async () => {
    const down = scriptedFetch([offline]);
    const first = make({ fetch: down.fetch, autoStart: false });
    first.send({ id: 'evt_survivor', topic: 'invoices', title: 'kept on disk' });
    await first.close();
    producer = undefined;

    const up = scriptedFetch([accepted]);
    const second = make({ fetch: up.fetch });
    expect(await second.flush(2000)).toBe(true);
    expect(JSON.parse(up.calls[0]!.body).id).toBe('evt_survivor');
  });

  it('ignores a second send with the same event id', async () => {
    const { fetch } = scriptedFetch([() => new Promise<Response>(() => undefined)]);
    const p = make({ fetch, autoStart: false });
    p.send({ id: 'evt_same', userId: 'u', title: 'x' });
    p.send({ id: 'evt_same', userId: 'u', title: 'y' });
    expect(p.stats().pending).toBe(1);
  });

  it('wake() skips the backoff wait', async () => {
    vi.useFakeTimers({ now: 0 });
    let online = false;
    const { fetch, calls } = scriptedFetch([() => (online ? accepted() : offline())]);
    const p = make({ fetch, backoff: { initialMs: 60_000 } });
    p.send({ userId: 'u', title: 'x' });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    online = true;
    p.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    expect(p.stats().pending).toBe(0);
  });

  it('flush() reports false when the outbox cannot drain in time', async () => {
    const { fetch } = scriptedFetch([offline]);
    const p = make({ fetch, backoff: { initialMs: 60_000 } });
    p.send({ userId: 'u', title: 'x' });
    expect(await p.flush(50)).toBe(false);
  });

  it('stop() pauses delivery and start() resumes it', async () => {
    const { fetch, calls } = scriptedFetch([accepted]);
    const p = make({ fetch, autoStart: false });
    p.send({ userId: 'u', title: 'x' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toHaveLength(0);
    p.start();
    expect(await p.flush(1000)).toBe(true);
    p.stop();
    p.send({ userId: 'u', title: 'y' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toHaveLength(1);
  });

  it('validates input synchronously and refuses work after close()', async () => {
    const { fetch } = scriptedFetch([accepted]);
    const p = make({ fetch });
    expect(() => p.send({ title: 'no target' })).toThrow(TypeError);
    expect(() => p.send({ userId: 'u' })).toThrow('a title or non-empty data is required');
    await p.close();
    expect(() => p.send({ userId: 'u', title: 'x' })).toThrow(ProducerClosedError);
    expect(() => new TingPingProducer({ endpoint: '', apiKey: 'k', apiSecret: 's', fetch })).toThrow(TypeError);
  });

  it('accepts an injected database and leaves it open on close', async () => {
    const db = openSqlite(':memory:');
    const { fetch } = scriptedFetch([accepted]);
    producer = new TingPingProducer({ endpoint: 'http://x/dispatch', apiKey: 'k', apiSecret: 's', database: db, fetch });
    producer.send({ userId: 'u', title: 'x' });
    expect(await producer.flush(1000)).toBe(true);
    await producer.close();
    producer = undefined;
    expect((db.prepare('SELECT COUNT(*) AS n FROM tingping_outbox').get() as { n: number }).n).toBe(0);
    db.close();
  });
});
