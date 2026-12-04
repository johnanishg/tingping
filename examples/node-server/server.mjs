// tingping on a plain node:http server with a node:sqlite device table.
//
//   npm install && npm start        # http://localhost:3000/tingping/health
//
// Then open the React example (examples/react-app) and send events with the Python
// agent (examples/python-agent --endpoint http://localhost:3000/tingping/dispatch
// --secrets ../node-server/data/secrets.json).
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { attachTingPing, TingPingEngine } from '@tingping/core';
import { loadSettings } from './settings.mjs';
import { SqliteStorageAdapter } from './sqlite-adapter.mjs';

/**
 * DEMO ONLY: trusts `Bearer demo:<user_id>` (or `?access_token=demo:<user_id>`).
 * In a real app, verify your session cookie or JWT here and return its user.
 */
export function demoAuthenticate({ headers, query }) {
  const header = headers.authorization?.startsWith('Bearer ') ? headers.authorization.slice('Bearer '.length) : null;
  const token = header ?? query.get('access_token') ?? '';
  if (!token.startsWith('demo:') || token.length === 'demo:'.length) return null;
  return { userId: token.slice('demo:'.length), tenantId: 'comp_99' };   // every demo user is in one demo company
}

export async function startServer({ port = 3000, host = '127.0.0.1', settings = loadSettings() } = {}) {
  const storage = new SqliteStorageAdapter(settings.databasePath);
  const engine = new TingPingEngine({
    storage,
    producerSecrets: { [settings.producerApiKey]: settings.producerSecret },
    vapid: settings.vapid,
  });
  engine.on('delivered', (e) => console.log(`delivered ${e.messageId} to ${e.token} via ${e.channel}`));

  // Your own routes live here; tingping answers everything under /tingping before this runs.
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ tingping: '/tingping/health' }));
  });
  const attachment = attachTingPing({
    httpServer: server,
    engine,
    authenticate: demoAuthenticate,
    cors: { origin: settings.corsOrigins },
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  const url = `http://${host}:${server.address().port}`;

  const close = async () => {
    await engine.close();
    await attachment.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    storage.close();
  };
  return { url, engine, storage, close };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const settings = loadSettings();
  const { url, close } = await startServer({ port: Number(process.env.PORT ?? 3000), settings });
  console.log(`tingping listening on ${url}/tingping`);
  console.log(`producer API key "${settings.producerApiKey}"; secret in ${settings.secretsPath}`);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      void close().then(() => process.exit(0));
    });
  }
}
