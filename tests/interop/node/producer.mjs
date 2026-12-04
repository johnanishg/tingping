// Sends events with @tingping/producer and waits for the outbox to drain.
//   node producer.mjs <endpoint> <api key> <api secret> <sqlite path> '<JSON array of SendInput>'
// Prints {"event":"sent","ids":[...]} then {"event":"flushed","ok":true|false,"stats":{...}}.
// With TP_ENQUEUE_ONLY=1 it only writes the events to the outbox and exits without delivering.
import { emit, load } from './lib.mjs';

const [endpoint, apiKey, apiSecret, sqlitePath, inputs] = process.argv.slice(2);
const { TingPingProducer } = await load('producer');

const producer = new TingPingProducer({
  endpoint,
  apiKey,
  apiSecret,
  sqlitePath,
  autoStart: process.env.TP_ENQUEUE_ONLY !== '1',
  backoff: { initialMs: 50, maxMs: 200 },
  onDeadLetter: (row, reason) => emit({ event: 'dead', event_id: row.eventId, reason }),
});
const ids = JSON.parse(inputs).map((input) => producer.send(input));
emit({ event: 'sent', ids });
if (process.env.TP_ENQUEUE_ONLY === '1') {
  await producer.close();
  process.exit(0);
}
const ok = await producer.flush(15_000);
emit({ event: 'flushed', ok, stats: producer.stats() });
await producer.close();
