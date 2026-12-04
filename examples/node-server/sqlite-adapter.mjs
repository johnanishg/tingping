// A tingping storage adapter over the built-in node:sqlite module.
// The same five methods map onto any database: swap the SQL for your Postgres or MySQL client.
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS push_devices (
  token          TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  tenant_id      TEXT,
  platform       TEXT NOT NULL,
  subscription   TEXT,             -- Web Push subscription JSON, or NULL
  topics         TEXT NOT NULL,    -- JSON array of strings
  device_meta    TEXT NOT NULL,    -- JSON object
  encryption_key TEXT,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_devices_user ON push_devices (user_id);
CREATE INDEX IF NOT EXISTS push_devices_tenant ON push_devices (tenant_id);
`;

const COLUMNS = 'token, user_id, tenant_id, platform, subscription, topics, device_meta, encryption_key, updated_at';

function toRecord(row) {
  return {
    userId: row.user_id,
    tenantId: row.tenant_id,
    platform: row.platform,
    token: row.token,
    subscription: row.subscription === null ? null : JSON.parse(row.subscription),
    topics: JSON.parse(row.topics),
    deviceMeta: JSON.parse(row.device_meta),
    encryptionKey: row.encryption_key,
    updatedAt: Number(row.updated_at),
  };
}

/** @implements {import('@tingping/core').PushStorageAdapter} */
export class SqliteStorageAdapter {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(SCHEMA);
    this.upsert = this.db.prepare(`INSERT OR REPLACE INTO push_devices (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.remove = this.db.prepare('DELETE FROM push_devices WHERE token = ?');
    this.byUser = this.db.prepare(`SELECT ${COLUMNS} FROM push_devices WHERE user_id = ?`);
    this.byTenant = this.db.prepare(`SELECT ${COLUMNS} FROM push_devices WHERE tenant_id = ?`);
    this.byTopic = this.db.prepare(
      `SELECT ${COLUMNS} FROM push_devices WHERE EXISTS (SELECT 1 FROM json_each(push_devices.topics) WHERE json_each.value = ?)`,
    );
  }

  saveDevice(record) {
    this.upsert.run(
      record.token,
      record.userId,
      record.tenantId,
      record.platform,
      record.subscription === null ? null : JSON.stringify(record.subscription),
      JSON.stringify(record.topics),
      JSON.stringify(record.deviceMeta),
      record.encryptionKey,
      record.updatedAt,
    );
  }

  removeDevice(token) {
    this.remove.run(token);
  }

  getDevicesByUserId(userId) {
    return this.byUser.all(userId).map(toRecord);
  }

  getDevicesByTenantId(tenantId) {
    return this.byTenant.all(tenantId).map(toRecord);
  }

  getDevicesByTopic(topic) {
    return this.byTopic.all(topic).map(toRecord);
  }

  close() {
    this.db.close();
  }
}
