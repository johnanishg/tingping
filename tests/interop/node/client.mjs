// A @tingping/client-core client (as used by @tingping/web and @tingping/react-native) under Node.
//   node client.mjs <server url> <user id> <device id> <auth token> <header|query>
// Prints {"event":"ready"} once connected, then {"event":"notification","frame":{...}} per frame.
// Closing stdin unregisters the device and exits.
import { emit, load, untilParentCloses, WebSocket } from './lib.mjs';

const [serverUrl, userId, deviceId, authToken, socketAuth] = process.argv.slice(2);
const { TingPingClient } = await load('client-core');

const client = new TingPingClient({
  serverUrl,
  userId,
  deviceId,
  platform: 'android',
  authToken,
  topics: ['interop'],
  sendAuthHeaderOnSocket: socketAuth === 'header',
  createWebSocket: (url, headers) => new WebSocket(url, headers === undefined ? undefined : { headers }),
  backoff: { initialMs: 50, maxMs: 200 },
});
client.on('ready', (frame) => emit({ event: 'ready', device_id: frame.device_id }));
client.on('notification', (frame) => emit({ event: 'notification', frame }));
client.on('error', (error) => emit({ event: 'error', code: error.code, message: error.message }));
client.on('status', (status) => emit({ event: 'status', status }));
await client.start();

await untilParentCloses();
await client.unregister();
client.disconnect();
