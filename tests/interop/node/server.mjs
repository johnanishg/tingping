// A @tingping/core server on 127.0.0.1:<random port>, unauthenticated, for Python producers and clients.
//   env TP_PRODUCER_SECRETS='{"tp_key":"secret"}'
// Prints {"event":"listening","url":...}, then {"event":"accepted",...} and {"event":"delivered",...} as they happen.
import { createServer } from 'node:http';
import { emit, load, silentLogger, untilParentCloses } from './lib.mjs';

const { attachTingPing, InMemoryStorageAdapter, TingPingEngine } = await load('core');

const engine = new TingPingEngine({
  storage: new InMemoryStorageAdapter(),
  producerSecrets: JSON.parse(process.env.TP_PRODUCER_SECRETS ?? '{}'),
  logger: silentLogger,
});
engine.on('accepted', (e) => emit({ event: 'accepted', event_id: e.eventId, duplicate: e.duplicate }));
engine.on('delivered', (e) => emit({ event: 'delivered', message_id: e.messageId, token: e.token }));

const server = createServer();
const attachment = attachTingPing({ httpServer: server, engine });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
emit({ event: 'listening', url: `http://127.0.0.1:${server.address().port}` });

await untilParentCloses();
await engine.close();
await attachment.close();
server.closeAllConnections();
server.close();
