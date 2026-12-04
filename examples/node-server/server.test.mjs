// node --test: the adapter passes tingping's conformance suite, and the server speaks the protocol.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { computeSignature } from '@tingping/core';
import { adapterConformanceCases } from '@tingping/core/testing';
import { loadSettings } from './settings.mjs';
import { startServer } from './server.mjs';
import { SqliteStorageAdapter } from './sqlite-adapter.mjs';

const opened = [];
after(() => {
  for (const adapter of opened) adapter.close();
});

describe('SqliteStorageAdapter conformance', () => {
  for (const testCase of adapterConformanceCases(() => {
    const adapter = new SqliteStorageAdapter(':memory:');
    opened.push(adapter);
    return adapter;
  })) {
    it(testCase.name, testCase.run);
  }
});

describe('example server', () => {
  it('registers devices with demo auth and accepts signed events', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'tingping-example-'));
    try {
      const settings = loadSettings(dataDir);
      assert.deepEqual(loadSettings(dataDir), settings, 'secrets are generated once, then reused');
      const server = await startServer({ port: 0, settings });
      try {
        assert.deepEqual(await (await fetch(`${server.url}/tingping/health`)).json(), { status: 'ok' });
        const vapid = await (await fetch(`${server.url}/tingping/vapid-public-key`)).json();
        assert.equal(vapid.public_key, settings.vapid.publicKey);

        const device = { user_id: 'alice', platform: 'web', token: 'dev_alice', topics: ['news'] };
        const post = (headers) =>
          fetch(`${server.url}/tingping/devices/register`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify(device),
          });
        assert.equal((await post({})).status, 401);
        assert.equal((await post({ authorization: 'Bearer demo:alice' })).status, 200);
        const [stored] = server.storage.getDevicesByTopic('news');
        assert.equal(stored.userId, 'alice');
        assert.equal(stored.tenantId, 'comp_99');

        const body = JSON.stringify({ id: 'evt_example_1', target: { user_id: 'alice' }, notification: { title: 'Hello' } });
        const timestamp = String(Date.now());
        const dispatch = await fetch(`${server.url}/tingping/dispatch`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': settings.producerApiKey,
            'x-timestamp': timestamp,
            'x-signature': computeSignature(settings.producerSecret, timestamp, body),
          },
          body,
        });
        assert.equal(dispatch.status, 202);
        assert.deepEqual(await dispatch.json(), { status: 'accepted', event_id: 'evt_example_1' });
      } finally {
        await server.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
