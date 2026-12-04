# Example: React app with @tingping/web

A sign-in screen, a live notification list and a Web Push opt-in.

```bash
npm install                     # links @tingping/web from ../../npm/client-web; build it first
VITE_TINGPING_URL=http://localhost:8000/tingping npm run dev    # or :3000 for the Node server
```

Things to notice:

- `npm run dev` and `npm run build` first copy the package's service worker to `public/sw.js` (`scripts/copy-sw.mjs`), so it is served from the site root.
- `authToken` is `demo:<user>`, which the example servers accept. In your app, pass your real session token or a function returning it.
- **Enable notifications** calls `requestPushPermission()` from a click, as browsers require. After that, events arrive through Web Push with the tab closed. Clicking one focuses the app and fires `onNotificationTap`.
- `vite.config.ts` dedupes React. That is only needed because `@tingping/web` is linked from the monorepo; with the published package, a normal install already shares one copy.

Outside this repository, depend on `"@tingping/web": "^0.1.0"`.
