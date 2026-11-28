/// <reference lib="webworker" />
import { UNSUPPORTED_NOTICE } from "../lib/platform/requirements.ts";

declare const self: ServiceWorkerGlobalScope;

/**
 * 必要な機能が足りない iOS 用の最小の SW。ジョブは処理せず、push には一般の通知だけを出す
 * （iOS は push ごとに通知の表示を求める）。通知に秘密・要求の中身は入れない。
 */
export function startUnsupported(): void {
  self.addEventListener("install", (event) => {
    event.waitUntil(self.skipWaiting());
  });
  self.addEventListener("activate", (event) => {
    event.waitUntil(self.clients.claim());
  });
  self.addEventListener("push", (event) => {
    event.waitUntil(
      self.registration.showNotification("Rime", {
        body: UNSUPPORTED_NOTICE,
        tag: "rime-unsupported",
      }),
    );
  });
  self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    event.waitUntil(self.clients.openWindow("/"));
  });
}
