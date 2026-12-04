/// <reference lib="webworker" />
/**
 * tingping service worker. Built to `@tingping/web/sw.js` as a standalone script:
 * copy it to your site root, or `importScripts('/tingping-sw.js')` from your own
 * service worker. Optional settings can be placed on `self.TINGPING_SW_OPTIONS`
 * before importing.
 */
import { handleNotificationClick, handlePush, type SwOptions, type SwScopeLike } from './sw-handlers.js';

declare const self: ServiceWorkerGlobalScope & { TINGPING_SW_OPTIONS?: SwOptions };

const scope = self as unknown as SwScopeLike;

self.addEventListener('push', (event: PushEvent) => {
  event.waitUntil(handlePush(scope, event.data ? event.data.text() : null, self.TINGPING_SW_OPTIONS));
});

self.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close();
  event.waitUntil(handleNotificationClick(scope, event.notification.data));
});
