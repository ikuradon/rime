/// <reference lib="webworker" />

// Service Worker of the Rime WebApp. The logic lives in $lib/worker (A10); this file only wires
// the worker globals to it: push -> PushHandler, notificationclick -> the confirmation page.

import { APPROVAL_CHANNEL, ACCOUNT_CHANNEL } from "../lib/ui/confirm-contract.ts";
import { openNotificationTarget } from "../lib/worker/click.ts";
import { PushHandler } from "../lib/worker/handler.ts";
import { CLEANUP_NOTIFICATIONS, NotificationCleanup } from "../lib/worker/notification-cleanup.ts";
import { ServerClock } from "../lib/worker/clock.ts";
import { openWorkerSession } from "../lib/worker/session.ts";
import { syncClock } from "../lib/worker/session-runtime.ts";
import { Connection } from "../lib/storage/connection.ts";
import { ApprovalMailbox } from "../lib/worker/approval-mailbox.ts";
import { WorkerDiagnostics } from "../lib/worker/diagnostics.ts";

declare const self: ServiceWorkerGlobalScope;

const notifier = new NotificationCleanup(self.registration, self.caches, self.location.origin);
const collect = () => notifier.collect().catch(() => {});

// 署名器・ハブ・ジョブの期限が同じ、サーバに補正した時計を使う。
const clock = new ServerClock();
const approvalChannel = new BroadcastChannel(APPROVAL_CHANNEL);
const db = new Connection();
const handler = new PushHandler({
  open: openWorkerSession(self.location.origin, clock),
  syncClock: syncClock(self.location.origin, clock),
  notifier,
  approvalChannel,
  approvalMailbox: new ApprovalMailbox(db),
  diagnostics: new WorkerDiagnostics(db),
  accountChannel: new BroadcastChannel(ACCOUNT_CHANNEL),
  locks: navigator.locks,
  now: () => clock.now(),
  report: (where, error) => {
    // 秘密を含めないよう、場所と例外の名前だけ。
    console.warn("rime sw", where, error instanceof Error ? error.name : "error");
  },
});

approvalChannel.addEventListener("message", (event) => {
  handler.receiveApproval(event.data);
});

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function payload(event: PushEvent): unknown {
  try {
    return event.data?.json();
  } catch {
    return undefined;
  }
}

self.addEventListener("push", (event) => {
  event.waitUntil(handler.handle(payload(event)));
  event.waitUntil(collect());
});

self.addEventListener("message", (event) => {
  if (event.isTrusted && event.data === CLEANUP_NOTIFICATIONS) event.waitUntil(collect());
});

self.addEventListener("notificationclick", (event) => {
  event.waitUntil(notifier.dismiss(event.notification).catch(() => {}));
  event.waitUntil(collect());
  event.waitUntil(
    openNotificationTarget(self.clients, self.location.origin, event.notification.data).catch(
      () => {},
    ),
  );
});
