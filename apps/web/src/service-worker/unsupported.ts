/// <reference lib="webworker" />
import { UNSUPPORTED_NOTICE } from "../lib/platform/requirements.ts";

declare const self: ServiceWorkerGlobalScope;

const canNotify = (): boolean =>
  typeof (self.registration as { showNotification?: unknown } | undefined)?.showNotification ===
  "function";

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
    const options = {
      body: UNSUPPORTED_NOTICE,
      tag: "rime-unsupported",
      navigate: new URL("/", self.location.origin).href,
    };
    // 通知 API 自体が無い環境では出せない。例外にせず、ジョブにも入らず終える。
    event.waitUntil(
      Promise.resolve()
        .then(() => (canNotify() ? self.registration.showNotification("Rime", options) : undefined))
        .catch(() => {}),
    );
  });
  self.addEventListener("notificationclick", (event) => {
    event.waitUntil(
      Promise.resolve()
        .then(() => {
          event.notification.close();
          return self.clients.openWindow("/");
        })
        .catch(() => {}),
    );
  });
}
