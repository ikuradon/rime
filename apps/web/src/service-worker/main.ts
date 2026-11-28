/// <reference lib="webworker" />
// oxlint-disable import/max-dependencies, eslint/max-lines-per-function, unicorn/consistent-function-scoping -- entry point wires browser events to the two configured protocols

// Service Worker of the Rime WebApp. The logic lives in $lib/worker (A10); this file only wires
// the worker globals to it: push -> PushHandler, notificationclick -> the confirmation page.

import {
  APPROVAL_CHANNEL,
  ACCOUNT_CHANNEL,
  confirmationTarget,
  parseConfirmQuery,
} from "../lib/ui/confirm-contract.ts";
import { openNotificationTarget } from "../lib/worker/click.ts";
import { PushHandler } from "../lib/worker/handler.ts";
import { CLEANUP_NOTIFICATIONS, NotificationCleanup } from "../lib/worker/notification-cleanup.ts";
import { ServerClock } from "../lib/worker/clock.ts";
import { openWorkerSession } from "../lib/worker/session.ts";
import { syncClock } from "../lib/worker/session-runtime.ts";
import { Connection } from "../lib/storage/connection.ts";
import { ApprovalMailbox } from "../lib/worker/approval-mailbox.ts";
import { createWorkerObserver } from "../lib/observability/worker.ts";

import { jobProtocol } from "../lib/ui/runtime.ts";
import { parsePushMessage } from "../lib/worker/payload.ts";
import { SharedWorker } from "../lib/worker/shared-worker.ts";
import { openSharedSession } from "../lib/worker/shared-session.ts";
import { sharedHint } from "../lib/worker/shared-mailbox.ts";

declare const self: ServiceWorkerGlobalScope;

/** 機能がそろっているときだけ呼ぶ（index.ts が検査する）。 */
export function start(): void {
  const notifier = new NotificationCleanup(
    self.registration,
    self.caches,
    self.location.origin,
    jobProtocol === 2,
  );
  const collect = () => notifier.collect().catch(() => {});

  // 署名器・ハブ・ジョブの期限が同じ、サーバに補正した時計を使う。
  const clock = new ServerClock();
  const approvalChannel = new BroadcastChannel(APPROVAL_CHANNEL);
  const db = new Connection();
  // 開発・検証のビルドで実行時の設定が有効なときだけ送る観測。既定のビルドでは何もしない。
  const observer = createWorkerObserver();
  const diagnostics = observer.diagnostics(db);
  const handler = new PushHandler({
    open: openWorkerSession(self.location.origin, clock, observer.stage),
    syncClock: syncClock(self.location.origin, clock),
    notifier,
    ...(jobProtocol === 2 && {
      reserveUpdate: (instance: string) => notifier.reserve(instance),
      onRevoked: (account: string) => notifier.closeAccount(account),
    }),
    approvalChannel,
    approvalMailbox: new ApprovalMailbox(db),
    diagnostics,
    accountChannel: new BroadcastChannel(ACCOUNT_CHANNEL),
    locks: navigator.locks,
    now: () => clock.now(),
    report: (where, error) => {
      // 秘密を含めないよう、場所と例外の名前だけ。
      console.warn("rime sw", where, error instanceof Error ? error.name : "error");
      observer.report(where, error);
    },
  });

  const shared =
    jobProtocol === 2
      ? new SharedWorker({
          db,
          locks: navigator.locks,
          notifier,
          syncClock: syncClock(self.location.origin, clock),
          open: openSharedSession(self.location.origin, clock, observer.stage),
          changed: async (account, job, signal) => {
            for (const client of await self.clients.matchAll({
              type: "window",
              includeUncontrolled: true,
            })) {
              signal.throwIfAborted();
              if (new URL(client.url).origin === self.location.origin) {
                // oxlint-disable-next-line unicorn/require-post-message-target-origin -- same-origin WindowClient
                client.postMessage({ type: "approval.changed", account, job });
              }
            }
          },
          report: (where, error) => {
            console.warn("rime sw", where, error instanceof Error ? error.name : "error");
            observer.report(where, error);
          },
          ...(observer.stage === undefined ? {} : { stage: observer.stage }),
        })
      : undefined;

  const cleanup = async () => {
    await shared?.cleanup();
  };
  const collectShared = () => cleanup().then(collect);

  // 観測の送信の完了は、処理の Promise とは別に waitUntil へ登録する（処理は観測先の遅れを待たない）。
  function observed<T>(event: ExtendableEvent, work: Promise<T>): Promise<T> {
    event.waitUntil(observer.after(work));
    return work;
  }

  function waitForShared(
    event: ExtendableEvent,
    work: Promise<void>,
    sweep: () => Promise<void>,
  ): void {
    event.waitUntil(
      work.then(sweep, async (error: unknown) => {
        await sweep();
        throw error;
      }),
    );
  }

  approvalChannel.addEventListener("message", (event) => {
    handler.receiveApproval(event.data);
  });

  self.addEventListener("install", (event) => {
    event.waitUntil(self.skipWaiting());
  });

  self.addEventListener("activate", (event) => {
    event.waitUntil(self.clients.claim());
    if (shared !== undefined) event.waitUntil(collectShared());
  });

  function payload(event: PushEvent): unknown {
    try {
      return event.data?.json();
    } catch {
      return undefined;
    }
  }

  self.addEventListener("push", (event) => {
    const data = payload(event);
    observer.pushReceived(data);
    const message = shared === undefined ? null : parsePushMessage(data);
    const keepAlive = (pending: Promise<void>) => {
      event.waitUntil(pending);
    };
    if (shared === undefined) {
      event.waitUntil(observed(event, handler.handle(data, keepAlive)));
    } else {
      const work =
        message?.type === "job"
          ? observer.timeShared(message.type, () => shared.push(message, keepAlive)).catch(() => {})
          : handler.handle(data, keepAlive);
      waitForShared(
        event,
        observed(
          event,
          message?.type === "job" || message?.type === "sync"
            ? work.then(() => shared.tick(message.account_id))
            : work,
        ),
        cleanup,
      );
    }
    event.waitUntil(collect());
  });

  self.addEventListener("message", (event) => {
    if (!event.isTrusted) return;
    if (event.data === CLEANUP_NOTIFICATIONS)
      event.waitUntil(shared === undefined ? collect() : collectShared());
    if (
      shared === undefined ||
      event.source === null ||
      !("url" in event.source) ||
      event.source.type !== "window" ||
      new URL(event.source.url).origin !== self.location.origin
    )
      return;
    const hint = sharedHint(event.data);
    if (hint?.type === "approval.tick")
      waitForShared(event, observed(event, shared.tick(hint.account)), collectShared);
    if (hint?.type === "approval.resume")
      waitForShared(
        event,
        observed(
          event,
          shared.resume(hint.account, hint.job).then(() => shared.tick(hint.account)),
        ),
        collectShared,
      );
  });

  self.addEventListener("notificationclick", (event) => {
    event.waitUntil(notifier.dismiss(event.notification).catch(() => {}));
    event.waitUntil(collect());
    const attempt = crypto.randomUUID();
    diagnostics.record("click", attempt);
    const data: unknown = event.notification.data;
    event.waitUntil(
      observed(
        event,
        openNotificationTarget(self.clients, self.location.origin, data, (step) => {
          diagnostics.record(step, attempt);
        })
          .catch(() => {
            diagnostics.record("click-failed", attempt);
          })
          .then(() => diagnostics.flush()),
      ),
    );
    if (shared !== undefined && data !== null && typeof data === "object" && "url" in data) {
      const target = confirmationTarget(data.url, self.location.origin);
      const query = target === null ? null : parseConfirmQuery(target.searchParams);
      if (query !== null)
        waitForShared(event, observed(event, shared.resume(query.accountId, query.jobId)), cleanup);
    }
  });
}
