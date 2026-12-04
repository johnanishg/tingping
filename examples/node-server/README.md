# Example: @tingping/core on node:http

- `server.mjs`: `attachTingPing` on a plain `node:http` server. Your own routes stay in the request handler.
  - `demoAuthenticate` trusts `Bearer demo:<user>`. **Replace it with your real auth.**
- `sqlite-adapter.mjs`: the five-method storage adapter over the built-in `node:sqlite`. Port the SQL to your own database.
- `settings.mjs`: creates `data/secrets.json` (VAPID keys and the producer secret, in the same format as the Python example) and `data/devices.db`.

```bash
npm install     # links @tingping/core from ../../npm/core; build it first (cd ../../npm && npm run build)
npm start       # http://localhost:3000/tingping/health
```

Outside this repository, depend on the published package instead: `"@tingping/core": "^0.1.0"`.

Environment variables:

- `PORT` changes the port.
- `TINGPING_DATA_DIR` moves `data/`.
- `TINGPING_CORS_ORIGINS` (comma-separated) changes the allowed browser origins.

Tests: `npm test` runs the adapter through `@tingping/core/testing`, and checks registration and a signed dispatch.
