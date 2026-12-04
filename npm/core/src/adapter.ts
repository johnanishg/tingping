import type { DeviceRegistration } from './types.js';

/**
 * Connects tingping to the host's own database (PROTOCOL.md §8).
 *
 * Implementations must be safe to call concurrently. Every method may be
 * synchronous or return a promise.
 */
export interface PushStorageAdapter {
  /** Inserts or replaces the registration identified by `record.token`. */
  saveDevice(record: DeviceRegistration): Promise<void> | void;
  /** Deletes a registration. Unknown tokens are not an error. */
  removeDevice(token: string): Promise<void> | void;
  /** All devices registered to a user. */
  getDevicesByUserId(userId: string): Promise<DeviceRegistration[]> | DeviceRegistration[];
  /** All devices of every user in a tenant / organization. */
  getDevicesByTenantId(tenantId: string): Promise<DeviceRegistration[]> | DeviceRegistration[];
  /** All devices subscribed to a pub/sub topic. */
  getDevicesByTopic(topic: string): Promise<DeviceRegistration[]> | DeviceRegistration[];
}

function cloneRecord(record: DeviceRegistration): DeviceRegistration {
  return {
    ...record,
    subscription:
      record.subscription === null
        ? null
        : { endpoint: record.subscription.endpoint, keys: { ...record.subscription.keys } },
    topics: [...record.topics],
    deviceMeta: structuredClone(record.deviceMeta),
  };
}

/**
 * A process-local adapter for tests, demos and single-instance deployments.
 * Registrations are lost on restart.
 */
export class InMemoryStorageAdapter implements PushStorageAdapter {
  private readonly devices = new Map<string, DeviceRegistration>();

  saveDevice(record: DeviceRegistration): Promise<void> {
    this.devices.set(record.token, cloneRecord(record));
    return Promise.resolve();
  }

  removeDevice(token: string): Promise<void> {
    this.devices.delete(token);
    return Promise.resolve();
  }

  getDevicesByUserId(userId: string): Promise<DeviceRegistration[]> {
    return Promise.resolve(this.filter((d) => d.userId === userId));
  }

  getDevicesByTenantId(tenantId: string): Promise<DeviceRegistration[]> {
    return Promise.resolve(this.filter((d) => d.tenantId === tenantId));
  }

  getDevicesByTopic(topic: string): Promise<DeviceRegistration[]> {
    return Promise.resolve(this.filter((d) => d.topics.includes(topic)));
  }

  /** Number of stored registrations (not part of the adapter contract). */
  get size(): number {
    return this.devices.size;
  }

  private filter(predicate: (device: DeviceRegistration) => boolean): DeviceRegistration[] {
    const out: DeviceRegistration[] = [];
    for (const device of this.devices.values()) {
      if (predicate(device)) out.push(cloneRecord(device));
    }
    return out;
  }
}
