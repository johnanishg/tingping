// Local state for the example: data/ holds the device database and secrets.json.
// On first start it generates a VAPID key pair and a producer secret, in the same
// format as the Python example, so the Python agent can read them.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateVapidKeys } from '@tingping/core';

const DEFAULT_DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), 'data');

export function loadSettings(dataDir = process.env.TINGPING_DATA_DIR ?? DEFAULT_DATA_DIR) {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, 'secrets.json');
  let stored;
  if (existsSync(path)) {
    stored = JSON.parse(readFileSync(path, 'utf8'));
  } else {
    const keys = generateVapidKeys();
    stored = {
      producer_api_key: 'tp_example',
      producer_secret: randomBytes(32).toString('base64url'),
      vapid_subject: 'mailto:admin@localhost',
      vapid_public_key: keys.publicKey,
      vapid_private_key: keys.privateKey,
    };
    writeFileSync(path, `${JSON.stringify(stored, null, 2)}\n`);
  }
  const origins = process.env.TINGPING_CORS_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173';
  return {
    dataDir,
    secretsPath: path,
    databasePath: join(dataDir, 'devices.db'),
    producerApiKey: stored.producer_api_key,
    producerSecret: stored.producer_secret,
    vapid: { subject: stored.vapid_subject, publicKey: stored.vapid_public_key, privateKey: stored.vapid_private_key },
    corsOrigins: origins.split(',').map((o) => o.trim()).filter(Boolean),
  };
}
