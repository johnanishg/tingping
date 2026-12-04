import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { attachTingPing, InMemoryStorageAdapter, TingPingEngine } from '@tingping/core';
import { TingPingProducer } from '../src/index.js';

/**
 * Runs the producer against the real @tingping/core server over HTTP, including
 * a server outage in the middle of a burst.
 */

const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startServer(port = 0): Promise<{ engine: TingPingEngine; port: number; stop: () => Promise<void> }> {
  const storage = new InMemoryStorageAdapter();
  const engine = new TingPingEngine({ storage, producerSecrets: { tp_live_agent_01: 'agent-secret' }, logger: silent });
  const server: Server = createServer();
  const attachment = attachTingPing({ httpServer: server, engine });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));
  const stop = async (): Promise<void> => {
    await engine.close();
    await attachment.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { engine, port: (server.address() as AddressInfo).port, stop };
}

function collectFrames(url: string): Promise<{ frames: any[]; ws: WebSocket }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const frames: any[] = [];
    ws.on('message', (data) => {
      const frame = JSON.parse(data.toString());
      frames.push(frame);
      if (frame.type === 'NOTIFICATION') ws.send(JSON.stringify({ type: 'ACK', message_id: frame.message_id }));
      if (frame.type === 'READY') resolve({ frames, ws });
    });
    ws.once('error', reject);
  });
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('producer → @tingping/core over HTTP', () => {
  it('delivers signed events to a connected device', async () => {
    const server = await startServer();
    cleanups.push(server.stop);
    await server.engine.registerDevice({ user_id: 'usr_101', tenant_id: 'comp_99', platform: 'android', token: 'dev_88' }, null);
    const { frames, ws } = await collectFrames(`ws://127.0.0.1:${server.port}/tingping/ws?user_id=usr_101&device_id=dev_88`);
    cleanups.push(async () => ws.close());

    const producer = new TingPingProducer({
      endpoint: `http://127.0.0.1:${server.port}/tingping/dispatch`,
      apiKey: 'tp_live_agent_01',
      apiSecret: 'agent-secret',
      sqlitePath: ':memory:',
    });
    cleanups.push(() => producer.close());
    const eventId = producer.send({
      tenantId: 'comp_99',
      title: 'Payment Received',
      body: 'Invoice #INV-2045 settled for ₹45,000',
      data: { voucher_id: 'INV-2045', amount: 45000 },
      priority: 'high',
    });
    expect(await producer.flush(5000)).toBe(true);
    await waitFor(() => frames.some((f) => f.type === 'NOTIFICATION'));
    expect(frames.find((f) => f.type === 'NOTIFICATION')).toMatchObject({
      event_id: eventId,
      notification: { title: 'Payment Received', body: 'Invoice #INV-2045 settled for ₹45,000' },
      data: { voucher_id: 'INV-2045', amount: 45000 },
    });
  });

  it('queues through a server outage and delivers in order once it is back', async () => {
    // Reserve a port, then take the server down.
    const first = await startServer();
    const port = first.port;
    await first.stop();

    const delivered: string[] = [];
    const producer = new TingPingProducer({
      endpoint: `http://127.0.0.1:${port}/tingping/dispatch`,
      apiKey: 'tp_live_agent_01',
      apiSecret: 'agent-secret',
      sqlitePath: ':memory:',
      backoff: { initialMs: 50, maxMs: 200 },
      onDelivered: (id) => delivered.push(id),
    });
    cleanups.push(() => producer.close());
    const ids = Array.from({ length: 5 }, (_, i) => producer.send({ id: `evt_${i}`, userId: 'u', title: `invoice ${i}` }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(delivered).toEqual([]);
    expect(producer.stats().pending).toBe(5);

    const second = await startServer(port);
    cleanups.push(second.stop);
    expect(await producer.flush(5000)).toBe(true);
    expect(delivered).toEqual(ids);
  });

  it('dead-letters events the server rejects as invalid', async () => {
    const server = await startServer();
    cleanups.push(server.stop);
    const dead: string[] = [];
    const producer = new TingPingProducer({
      endpoint: `http://127.0.0.1:${server.port}/tingping/dispatch`,
      apiKey: 'tp_live_agent_01',
      apiSecret: 'agent-secret',
      sqlitePath: ':memory:',
      onDeadLetter: (_row, reason) => dead.push(reason),
    });
    cleanups.push(() => producer.close());
    producer.send({ userId: 'u', title: 'x'.repeat(600) });
    expect(await producer.flush(5000)).toBe(true);
    expect(dead).toEqual(['HTTP 400 VALIDATION_ERROR']);
  });
});
