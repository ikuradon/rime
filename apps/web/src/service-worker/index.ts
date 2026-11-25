/// <reference lib="webworker" />

// Service Worker of the Rime WebApp.
//
// Later this is where Web Push messages from rime-server wake the app and
// signing requests are handled automatically. For now it only takes control
// of open pages as soon as it is installed.

declare const self: ServiceWorkerGlobalScope;

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});
