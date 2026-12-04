import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import type { PushStorageAdapter } from './adapter.js';
import type { DeviceRegistration } from './types.js';

/**
 * A storage adapter conformance suite that works with any test runner.
 *
 * ```ts
 * import { adapterConformanceCases } from '@tingping/core/testing';
 * for (const c of adapterConformanceCases(() => new PostgresAdapter(pool))) it(c.name, c.run);
 * ```
 *
 * The factory must return an adapter backed by empty storage.
 */
export interface ConformanceCase {
  name: string;
  run: () => Promise<void>;
}

export function makeDevice(overrides: Partial<DeviceRegistration> = {}): DeviceRegistration {
  return {
    userId: 'usr_1',
    tenantId: 'comp_1',
    platform: 'web',
    token: 'tok_1',
    subscription: null,
    topics: [],
    deviceMeta: {},
    encryptionKey: null,
    updatedAt: 1_735_689_600_000,
    ...overrides,
  };
}

function tokens(devices: DeviceRegistration[]): string[] {
  return devices.map((d) => d.token).sort();
}

export function adapterConformanceCases(
  factory: () => PushStorageAdapter | Promise<PushStorageAdapter>,
): ConformanceCase[] {
  return [
    {
      name: 'saveDevice stores every field and getDevicesByUserId returns it',
      async run() {
        const adapter = await factory();
        const device = makeDevice({
          platform: 'web',
          subscription: { endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } },
          topics: ['invoices', 'payments'],
          deviceMeta: { os: 'Windows 11', app_version: '1.0.0' },
          encryptionKey: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
        });
        await adapter.saveDevice(device);
        const found = await adapter.getDevicesByUserId('usr_1');
        strictEqual(found.length, 1);
        deepStrictEqual(found[0], device);
      },
    },
    {
      name: 'saveDevice upserts by token, including a change of owner',
      async run() {
        const adapter = await factory();
        await adapter.saveDevice(makeDevice({ token: 'shared', userId: 'usr_1', topics: ['a'] }));
        await adapter.saveDevice(makeDevice({ token: 'shared', userId: 'usr_2', topics: ['b'] }));
        deepStrictEqual(await adapter.getDevicesByUserId('usr_1'), []);
        const moved = await adapter.getDevicesByUserId('usr_2');
        strictEqual(moved.length, 1);
        deepStrictEqual(moved[0]?.topics, ['b']);
        deepStrictEqual(await adapter.getDevicesByTopic('a'), []);
      },
    },
    {
      name: 'removeDevice deletes the token and ignores unknown tokens',
      async run() {
        const adapter = await factory();
        await adapter.saveDevice(makeDevice({ token: 'tok_a' }));
        await adapter.saveDevice(makeDevice({ token: 'tok_b' }));
        await adapter.removeDevice('tok_a');
        await adapter.removeDevice('does-not-exist');
        deepStrictEqual(tokens(await adapter.getDevicesByUserId('usr_1')), ['tok_b']);
      },
    },
    {
      name: 'getDevicesByTenantId spans every user of the tenant only',
      async run() {
        const adapter = await factory();
        await adapter.saveDevice(makeDevice({ token: 't1', userId: 'u1', tenantId: 'comp_99' }));
        await adapter.saveDevice(makeDevice({ token: 't2', userId: 'u2', tenantId: 'comp_99' }));
        await adapter.saveDevice(makeDevice({ token: 't3', userId: 'u3', tenantId: 'comp_42' }));
        await adapter.saveDevice(makeDevice({ token: 't4', userId: 'u4', tenantId: null }));
        deepStrictEqual(tokens(await adapter.getDevicesByTenantId('comp_99')), ['t1', 't2']);
        deepStrictEqual(tokens(await adapter.getDevicesByTenantId('comp_42')), ['t3']);
        deepStrictEqual(await adapter.getDevicesByTenantId('nope'), []);
      },
    },
    {
      name: 'getDevicesByTopic returns subscribers across users and tenants',
      async run() {
        const adapter = await factory();
        await adapter.saveDevice(makeDevice({ token: 't1', userId: 'u1', topics: ['invoices'] }));
        await adapter.saveDevice(makeDevice({ token: 't2', userId: 'u2', tenantId: 'x', topics: ['invoices', 'payments'] }));
        await adapter.saveDevice(makeDevice({ token: 't3', userId: 'u3', topics: ['payments'] }));
        deepStrictEqual(tokens(await adapter.getDevicesByTopic('invoices')), ['t1', 't2']);
        deepStrictEqual(tokens(await adapter.getDevicesByTopic('payments')), ['t2', 't3']);
        deepStrictEqual(await adapter.getDevicesByTopic('none'), []);
      },
    },
    {
      name: 'returned records are copies: mutating them does not change storage',
      async run() {
        const adapter = await factory();
        await adapter.saveDevice(makeDevice({ topics: ['a'] }));
        const first = await adapter.getDevicesByUserId('usr_1');
        ok(first[0] !== undefined);
        first[0].topics.push('mutated');
        const again = await adapter.getDevicesByUserId('usr_1');
        deepStrictEqual(again[0]?.topics, ['a']);
      },
    },
    {
      name: 'unknown users return an empty list',
      async run() {
        const adapter = await factory();
        deepStrictEqual(await adapter.getDevicesByUserId('ghost'), []);
      },
    },
  ];
}
