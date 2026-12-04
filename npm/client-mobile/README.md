# @tingping/react-native

tingping for React Native. It delivers notifications in real time over a WebSocket while the app is running. On iOS it also sends pushes directly through APNs from your own server, end-to-end encrypted if you choose. No Firebase project is needed.

```bash
npm install @tingping/react-native @react-native-async-storage/async-storage
```

React Native 0.72+ and React 18+. Bring your own push-permission and APNs-token library (for example `expo-notifications` or `@react-native-community/push-notification-ios`); tingping does not wrap native modules.

## Usage

```tsx
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import { TingPingProvider, useTingPing } from '@tingping/react-native';

export function App() {
  const { user, accessToken } = useAuth();       // your auth
  return (
    <TingPingProvider
      serverUrl="https://api.example.com/tingping"
      userId={user?.id}                          // nothing connects while logged out
      authToken={accessToken}
      storage={AsyncStorage}                     // persists the generated device id
      getPushToken={async () => (await Notifications.getDevicePushTokenAsync()).data}   // iOS: the APNs token
      onNotification={(frame) => console.log('live', frame.notification?.title)}
    >
      <Navigator />
    </TingPingProvider>
  );
}

function Badge() {
  const { isConnected, notifications, deviceIdSource } = useTingPing();
  // deviceIdSource === 'apns' means Apple can wake this device when the app is closed
  return <Text>{isConnected ? '●' : '○'} {notifications.length}</Text>;
}
```

`useAuth` stands for your own app's auth.

### Notification taps

Pass `subscribeToNotificationTaps`: a function that registers with your push library's "notification opened" event, calls the `handler` it is given with the raw push payload (the iOS `userInfo` dictionary), and returns an unsubscribe function. tingping extracts its frame from the payload (`tp`, or `tp_enc` decrypted with `encryptionKey`), ignores pushes that are not tingping's, and calls `onNotificationTap(frame)`.

The context also provides `status`, `lastNotification`, `error`, `deviceId`, `reconnect()`, `unregister()` (call it on logout) and `clearNotifications()`.

## Platforms

**iOS**

- With `getPushToken`, the APNs device token becomes the device id. The server can then reach the device through Apple when the app is suspended or killed.
- The socket closes when the app goes to the background, because iOS would suspend it anyway; APNs covers the gap. It reconnects when the app becomes active, and the server replays anything buffered.
- Without `getPushToken`, the device is WebSocket-only.

**Android**

- There is no Firebase, so the WebSocket is the only channel.
- The socket stays open in the background by default (`disconnectInBackground={false}`). To keep receiving while the app is backgrounded for long periods, run the connection in a foreground service.
- Frames sent while the device is unreachable are buffered on the server, for the event's `ttl_seconds`, and delivered on the next connection.

## End-to-end encrypted APNs payloads

```ts
import { generateEncryptionKey, frameFromPushPayload } from '@tingping/react-native';

const key = generateEncryptionKey();   // store it in the keychain, shared with your Notification Service Extension
<TingPingProvider encryptionKey={key} ... />
```

The server then seals each APNs payload with AES-256-GCM (`tp_enc`), so Apple only relays ciphertext. Decrypt it in your Notification Service Extension with the same key. `frameFromPushPayload(userInfo, key)` does the same in JavaScript for notification taps.

## License

Apache License 2.0. Copyright 2026 InnvoSols Technologies. The `LICENSE` and `NOTICE` files ship with the package.
