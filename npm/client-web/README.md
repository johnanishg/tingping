# @tingping/web

tingping for React web apps. It delivers notifications in real time over a WebSocket while the app is open, and through Web Push (VAPID) when it is closed. It needs no Firebase project and no third-party push account: your own `@tingping/core` or `tingping-core` server does the sending.

```bash
npm install @tingping/web
```

## 1. Serve the service worker

The package ships a ready-made service worker. Copy it to your site root so it controls the whole origin:

```bash
cp node_modules/@tingping/web/dist/sw.js public/sw.js
```

Already have a service worker? Copy the file under another name instead, and load it from yours with `importScripts('/tingping-sw.js')`. Optional settings go on `self.TINGPING_SW_OPTIONS = { fallbackTitle, badge }` before the import. Then pass `serviceWorkerUrl` to the provider.

## 2. Wrap your app

```tsx
import { TingPingProvider } from '@tingping/web';

export function App() {
  const { user, accessToken } = useAuth();          // your auth
  return (
    <TingPingProvider
      serverUrl="https://api.example.com/tingping"
      userId={user?.id}                             // nothing connects while logged out
      tenantId={user?.orgId}
      authToken={accessToken}
      topics={['payments']}
      onNotificationTap={(frame) => navigate(frame.notification?.click_action ?? '/')}
    >
      <Routes />
    </TingPingProvider>
  );
}
```

## 3. Use it

```tsx
import { useTingPing } from '@tingping/web';

function Bell() {
  const { isConnected, notifications, pushPermission, requestPushPermission, clearNotifications } = useTingPing();
  return (
    <div>
      <span title={isConnected ? 'live' : 'offline'}>🔔 {notifications.length}</span>
      {pushPermission === 'default' && <button onClick={requestPushPermission}>Enable notifications</button>}
      <button onClick={clearNotifications}>Clear</button>
    </div>
  );
}
```

Ask for permission from a click, as above. Browsers block or silently ignore permission prompts that appear without a user gesture, which is why `autoRequestPermission` defaults to false.

The context also provides `status`, `lastNotification`, `error`, `deviceId`, `pushEnabled` and `unregister()`. Call `unregister()` on logout to remove the device and its push subscription.

## How delivery works

- **App open:** frames arrive over the WebSocket, are ACKed and de-duplicated, and are added to `notifications`. `onNotification` fires for each one.
- **App closed or in the background:**
  - The server sends a Web Push message.
  - The service worker shows it as a system notification. It also forwards it to any open tabs, so they stay in sync.
  - Data-only events are passed silently to visible tabs. When no tab is on screen, the worker shows a quiet notification instead, because browsers require one for every push.
- **Notification clicked:** an open tab is focused and gets `onNotificationTap`, with no reload. If no tab is open, the worker opens `click_action`.
- **Device offline:** the server buffers frames and replays them on reconnect.

## License

Apache License 2.0. Copyright 2026 InnvoSols Technologies. The `LICENSE` and `NOTICE` files ship with the package.
