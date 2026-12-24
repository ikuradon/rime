/// <reference lib="webworker" />
// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function, unicorn/consistent-function-scoping -- entry point wires browser events to the two configured protocols

// Service Worker of the Rime WebApp. The logic lives in $lib/worker (A10); this file only wires
// the worker globals to it: push -> PushHandler, notificationclick -> the confirmation page.

import { confirmationFragment } from "../lib/ui/confirm-fragment.ts";
import {
  APPROVAL_CHANNEL,
  ACCOUNT_CHANNEL,
  CONFIRM_CLICK_CHANNEL,
  confirmationWakeAttempt,
  confirmationTarget,
  parseConfirmQuery,
} from "../lib/ui/confirm-contract.ts";
import { openNotificationTarget } from "../lib/worker/click.ts";
import {
  currentConfirmationRoute,
  hasVisibleConfirmation,
} from "../lib/worker/confirmation-window.ts";
import { ConfirmationClickHints } from "../lib/worker/confirmation-click-hints.ts";
import { approvalDelivery, dropInsidePush } from "../lib/worker/approval-delivery.ts";
import { PushHandler } from "../lib/worker/handler.ts";
import {
  CLEANUP_NOTIFICATIONS,
  NotificationCleanup,
  notificationStamp,
} from "../lib/worker/notification-cleanup.ts";
import { ServerClock } from "../lib/worker/clock.ts";
import { openWorkerSession } from "../lib/worker/session.ts";
import { runtime, syncClock, useWorkerConnection } from "../lib/worker/session-runtime.ts";
import { revokeCurrent } from "../lib/worker/revoked.ts";
import { ApprovalMailbox } from "../lib/worker/approval-mailbox.ts";
import { Connection } from "../lib/storage/connection.ts";
import {
  DB_NAME,
  startAbortRows,
  startWriteMarks,
  transactionCensus,
} from "../lib/storage/index.ts";
import { EventScopes, type EventScope } from "../lib/worker/event-scope.ts";
import { createWorkerObserver } from "../lib/observability/worker.ts";

import { jobProtocol } from "../lib/ui/runtime.ts";
import { TAKE_OVER } from "../lib/ui/worker-update.ts";
import { webOrigin } from "../lib/account/recovery-runtime.ts";
import { apiEndpoint } from "../lib/api/api-origin.ts";
import { parsePushMessage } from "../lib/worker/payload.ts";
import { SharedWorker } from "../lib/worker/shared-worker.ts";
import { openSharedSession } from "../lib/worker/shared-session.ts";
import { SHARED_APPROVAL_CHANNEL, sharedHint } from "../lib/worker/shared-mailbox.ts";
import type { StageNotifier } from "../lib/signer/stage.ts";
import {
  parseProbe,
  declarativeProbe,
  declarativeProbePayload,
  localProbeVariant,
  probeFromTitle,
  probePath,
  probeTrace,
  runProbe,
} from "../lib/worker/notification-probe.ts";
import {
  noticeKind,
  notificationJob,
  traceWindows,
} from "../lib/worker/notification-diagnostics.ts";
import { updateNotice } from "../lib/worker/notice.ts";
import { workerRunQuery, workerRunReply } from "../lib/worker/worker-run.ts";

declare const self: ServiceWorkerGlobalScope;
declare const RIME_NOTIFICATION_PROBE: boolean;
declare const RIME_PUSH_DELIVERY_DROP: boolean;

/** 機能がそろっているときだけ呼ぶ（index.ts が検査する）。 */
export function start(): void {
  // この SW のグローバル（実行の場）の乱数 ID（R1d-2 の診断）。push・click・配送の行と、ページの問い合わせの答えに付ける。
  const run = crypto.randomUUID();
  const db = new Connection();
  useWorkerConnection(db);
  // 開発・検証のビルドで実行時の設定が有効なときだけ送る観測。既定のビルドでは何もしない。
  const observer = createWorkerObserver();
  const diagnostics = observer.diagnostics(db);
  // B1 (t442 option 2): each event that touches storage runs in a scope. The scope keeps the event alive until its
  // work and the work handed over with `adopt` have settled, then writes the event's diagnostics rows (one
  // transaction of the diagnostics database). Outside its events this global starts no main-database work of its own:
  // journal calls that resume late start nothing, and the notification sweep timer always leaves job notices (and so
  // the job resume) to the next event's sweep. The timer's own Cache Storage bookkeeping still runs.
  const census = transactionCensus();
  startWriteMarks(db, "sw", run);
  startAbortRows(diagnostics, { holder: "sw", run });
  const scopes = new EventScopes({ run, diagnostics, census, database: DB_NAME });
  const notifier = new NotificationCleanup(
    self.registration,
    self.caches,
    self.location.origin,
    jobProtocol === 2,
    jobProtocol === 2
      ? (attempt, tag) => {
          const job = /^rime-job:[0-9a-f]{64}:([0-9a-f]{64})/u.exec(tag)?.[1];
          diagnostics.local("notice-cleanup-close", {
            attempt,
            ...(job === undefined ? {} : { job }),
          });
        }
      : undefined,
    jobProtocol === 2
      ? async (tag) => {
          await shared?.noticeClosed(tag);
        }
      : undefined,
    (attempt, instance, tag, notice) => {
      const job = notificationJob(tag);
      diagnostics.local("notification-issued", {
        attempt,
        instance,
        notice,
        ...(job !== undefined && { job }),
      });
    },
  );
  const collect = () => notifier.collect().catch(() => {});

  // 署名器・ハブ・ジョブの期限が同じ、サーバに補正した時計を使う。
  const clock = new ServerClock();
  const approvalChannel = new BroadcastChannel(APPROVAL_CHANNEL);
  const sharedChannel =
    jobProtocol === 2 ? new BroadcastChannel(SHARED_APPROVAL_CHANNEL) : undefined;
  const clickHints =
    jobProtocol === 2
      ? new ConfirmationClickHints(new BroadcastChannel(CONFIRM_CLICK_CHANNEL))
      : undefined;
  const sharedStage: StageNotifier = (stage, job) => {
    const event = {
      claimed: "claim",
      resumed: "resume",
      approval_requested: "ask",
      deferred: "ask-stored",
      completed: "decided",
      released: "released",
      failed: "job-failed",
      signing: undefined,
      signed: undefined,
    } as const;
    if (event[stage] !== undefined) diagnostics.local(event[stage], { job });
    observer.stage?.(stage, job);
  };
  const report = (where: string, error: unknown) => {
    // 秘密を含めないよう、場所と例外の名前だけ。
    console.warn("rime sw", where, error instanceof Error ? error.name : "error");
    observer.report(where, error);
  };
  const handler = new PushHandler({
    open: openWorkerSession(self.location.origin, clock, observer.stage, report, (event) => {
      diagnostics.local(event);
    }),
    revokeCurrent: async (message) => revokeCurrent(await runtime(self.location.origin), message),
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
    report,
    adopt: scopes.adopt,
  });

  const deliveryDiagnostics: Parameters<typeof approvalDelivery>[3] = {
    local: (event, details) => {
      diagnostics.local(event, { ...details, run });
    },
  };
  const deliver = approvalDelivery(
    self.clients,
    self.location.origin,
    sharedChannel,
    deliveryDiagnostics,
  );
  // 試験用のビルドだけ（R1d-2 本体の試し。`VITE_RIME_UI_HARNESS=1` と `VITE_RIME_PUSH_DELIVERY_DROP=1`）: push が
  // 自分のジョブの処理で送る承認の知らせを、iPhone で見えた形にする（受け手のいない BroadcastChannel と、配送先の窓 0）。
  // push の処理の信号に印を付けて見分けるので、同じジョブでもページ起点の resume・tick・判断の配送はそのまま。
  // 製品のビルドには入らない（`check-ui-harness.mjs`）。
  const pushDelivery = RIME_PUSH_DELIVERY_DROP
    ? dropInsidePush(
        deliver,
        approvalDelivery(
          { matchAll: () => Promise.resolve([]) },
          self.location.origin,
          // 受け手のいない BroadcastChannel の代わり（名前は製品のビルドに入らないことの検査の印）。
          Object.assign({ postMessage: () => {} }, { name: "rime-test:push-delivery-drop" }),
          deliveryDiagnostics,
        ),
      )
    : undefined;

  const shared =
    jobProtocol === 2
      ? new SharedWorker({
          db,
          origin: apiEndpoint(self.location.origin, webOrigin).origin,
          now: () => clock.now(),
          locks: navigator.locks,
          notifier,
          syncClock: syncClock(self.location.origin, clock),
          open: openSharedSession(self.location.origin, clock, sharedStage),
          changed: pushDelivery?.changed ?? deliver,
          ...(RIME_PUSH_DELIVERY_DROP &&
            pushDelivery !== undefined && { pushSignal: pushDelivery.scope }),
          confirming: (account, job) =>
            hasVisibleConfirmation(self.clients, self.location.origin, account, job),
          report,
          stage: sharedStage,
          diagnostic: (event, job, details) => {
            diagnostics.local(event, { ...details, job, ...(event === "pending" && { run }) });
          },
          adopt: scopes.adopt,
          live: scopes.live,
        })
      : undefined;

  const collectShared = async () => {
    await shared?.cleanup();
    await collect();
  };

  // 観測の送信の完了は、処理の Promise とは別に waitUntil へ登録する（処理は観測先の遅れを待たない）。
  function observed<T>(event: Pick<ExtendableEvent, "waitUntil">, work: Promise<T>): Promise<T> {
    event.waitUntil(observer.after(work));
    return work;
  }

  async function finishShared(work: Promise<void>, sweep: () => Promise<void>): Promise<void> {
    try {
      await work;
    } finally {
      await sweep();
    }
  }

  function waitForShared(
    event: Pick<ExtendableEvent, "waitUntil">,
    work: Promise<void>,
    sweep: () => Promise<void>,
  ): void {
    event.waitUntil(finishShared(work, sweep));
  }

  approvalChannel.addEventListener("message", (event) => {
    handler.receiveApproval(event.data);
  });

  self.addEventListener("install", (event) => {
    event.waitUntil(self.skipWaiting());
  });

  // t569: until this event has ended, the browser may hold back every load of a document, and the built-in page with it.
  // So it waits for no storage, which may never answer (B1). The clean-up runs with the next push, and pages ask for it:
  // at their start, on `controllerchange`, back in front and every 30 s (routes/+layout.svelte).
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

  /**
   * B1 diagnostics: a `push-done` row once the promises this listener registered through `lifetime` have settled
   * (the push work, its observation, the shared sweep and the window trace). Work handed over with `adopt` is
   * waited for by the event's scope after this row (`sw-event-end` follows once it has settled). `count` is the
   * number of transactions this SW global still has open in the main database at that moment. The rows are written
   * at the end of the event. Probe-build probe pushes return before this.
   */
  function trackPush(
    scope: EventScope,
    attempt: string,
    at: number,
  ): { lifetime: Pick<ExtendableEvent, "waitUntil">; done: () => void } {
    const pending: Promise<unknown>[] = [];
    const lifetime = {
      waitUntil(promise: Promise<unknown>): void {
        pending.push(promise);
        scope.waitUntil(promise);
      },
    };
    const done = (): void => {
      scope.waitUntil(
        (async () => {
          // Iterated now: only the promises registered so far.
          await Promise.allSettled(pending);
          diagnostics.local("push-done", {
            attempt,
            count: census?.open(DB_NAME) ?? 0,
            durationMs: Math.max(0, Date.now() - at),
            run,
          });
        })(),
      );
    };
    return { lifetime, done };
  }

  self.addEventListener("push", (event) => {
    const scope = scopes.open(event, "push");
    try {
      push(event, scope);
    } finally {
      scope.close();
    }
  });

  function push(event: PushEvent, scope: EventScope): void {
    const at = Date.now();
    const data = payload(event);
    if (RIME_NOTIFICATION_PROBE) {
      const proposed = "notification" in event ? event.notification : null;
      const origin = self.location.origin;
      const nativeProbe = declarativeProbe(proposed, origin);
      const probe = nativeProbe ?? declarativeProbePayload(data, origin) ?? parseProbe(data);
      if (probe !== null) {
        const display = async (): Promise<void> => {
          const selected = { ...probe, variant: await localProbeVariant(db, probe) };
          const trace = probeTrace(diagnostics, selected);
          trace("probe-received");
          if (selected.variant === "v7") {
            trace(nativeProbe === null ? "probe-declarative-json" : "probe-declarative-native");
          }
          await runProbe(self.registration, selected, origin, trace);
        };
        scope.waitUntil(display());
        scope.waitUntil(
          traceWindows(self.clients, diagnostics, "push-windows", probe.reservation_id, {
            notice: "probe",
            run,
          }),
        );
        return;
      }
      // A declarative replacement requires a navigation URL. Keep the
      // fallback isolated to the test build and preserve recognized push traffic.
      if (proposed !== null && proposed !== undefined && parsePushMessage(data) === null) {
        diagnostics.local("probe-declarative-fallback");
        const { title, options } = updateNotice();
        const general = { ...options, navigate: origin + "/" };
        scope.waitUntil(self.registration.showNotification(title, general).catch(() => {}));
        return;
      }
    }
    observer.pushReceived(data);
    const message = parsePushMessage(data);
    const attempt = crypto.randomUUID();
    const { lifetime, done: pushDone } = trackPush(scope, attempt, at);
    // Work that ends after the listener's own (a notice's cleanup) stays inside the event.
    const keepAlive = (pending: Promise<void>) => {
      scopes.adopt(pending);
    };
    if (shared === undefined) {
      lifetime.waitUntil(observed(lifetime, handler.handle(data, keepAlive, attempt)));
    } else {
      if (message === null) diagnostics.local("push-unrecognized", { at });
      const work =
        message?.type === "job"
          ? observer
              .timeShared(message.type, () => shared.push(message, keepAlive, attempt))
              .catch(() => {})
          : handler.handle(data, keepAlive, attempt);
      waitForShared(
        lifetime,
        observed(
          lifetime,
          message?.type === "job" || message?.type === "sync"
            ? work.then(() => shared.tick(message.account_id))
            : work,
        ),
        collectShared,
      );
    }
    lifetime.waitUntil(
      traceWindows(self.clients, diagnostics, "push-windows", attempt, {
        ...(message?.type === "job" && { job: message.job_id }),
        run,
      }),
    );
    lifetime.waitUntil(collect());
    pushDone();
  }

  function sameOriginWindow(source: ExtendableMessageEvent["source"]): boolean {
    return (
      source !== null &&
      "url" in source &&
      source.type === "window" &&
      new URL(source.url).origin === self.location.origin
    );
  }

  self.addEventListener("message", (event) => {
    if (!event.isTrusted) return;
    if (event.data === TAKE_OVER) {
      event.waitUntil(self.skipWaiting());
      return;
    }
    // A scope only for a message that starts work (most messages start none).
    let scope: EventScope | undefined;
    const lifetime = {
      waitUntil(promise: Promise<unknown>): void {
        scope ??= scopes.open(event, "message");
        scope.waitUntil(promise);
      },
    };
    try {
      handleMessage(event, lifetime);
    } finally {
      scope?.close();
    }
  });

  function handleMessage(
    event: ExtendableMessageEvent,
    lifetime: Pick<ExtendableEvent, "waitUntil">,
  ): void {
    if (event.data === CLEANUP_NOTIFICATIONS)
      lifetime.waitUntil(shared === undefined ? collect() : collectShared());
    // 実行の場の ID の問い合わせ（R1d-2 の診断）。同じオリジンの窓からの、tick として有効な（account を含む）
    // メッセージに相乗りした nonce にだけ、その検証の後で MessagePort へ ID だけを返す。答えの失敗は tick に伝えない。
    const answer = (): void => {
      const nonce = workerRunQuery(event.data);
      if (nonce === undefined) return;
      try {
        event.ports?.[0]?.postMessage(workerRunReply(nonce, run));
      } catch {
        // 診断だけの失敗。
      }
    };
    if (shared === undefined) {
      // 版 1 は tick を扱わない。tick として有効な形のときだけ、問い合わせに答える。
      if (sharedHint(event.data)?.type === "approval.tick" && sameOriginWindow(event.source))
        answer();
      return;
    }
    if (event.source === null || !("url" in event.source) || !sameOriginWindow(event.source))
      return;
    const attempt = confirmationWakeAttempt(event.data);
    const port = event.ports?.[0];
    if (port !== undefined && attempt !== undefined) {
      clickHints?.reply(event.source.id, attempt, port);
      return;
    }
    const hint = sharedHint(event.data);
    if (hint?.type === "approval.tick") {
      waitForShared(lifetime, observed(lifetime, shared.tick(hint.account)), collectShared);
      answer();
    }
    if (hint?.type === "approval.resume")
      waitForShared(
        lifetime,
        observed(
          lifetime,
          shared.resume(hint.account, hint.job).then(() => shared.tick(hint.account)),
        ),
        collectShared,
      );
  }

  self.addEventListener("notificationclick", (event) => {
    const scope = scopes.open(event, "notificationclick");
    try {
      click(event, scope);
    } finally {
      scope.close();
    }
  });

  function click(event: NotificationEvent, scope: EventScope): void {
    // 通常・試験とも、ハンドラの先頭で実行の場の ID 付きの click を一行だけ記録する。B1: 行はイベントの終わりに
    // まとめて書く（scope）。着地（focus・navigate・open）はこの書き込みの成否を待たない（R1d-2 の診断）。
    const probe = RIME_NOTIFICATION_PROBE ? probeFromTitle(event.notification.title) : null;
    const attempt = probe?.reservation_id ?? crypto.randomUUID();
    if (RIME_NOTIFICATION_PROBE && probe !== null)
      diagnostics.local("click", { attempt, probeVariant: probe.variant, run });
    else diagnostics.record("click", attempt, run);
    if (RIME_NOTIFICATION_PROBE && probe !== null) {
      const trace = probeTrace(diagnostics, probe);
      scope.waitUntil(
        traceWindows(self.clients, diagnostics, "click-windows", probe.reservation_id, {
          notice: "probe",
          run,
        }),
      );
      scope.waitUntil(
        notifier.dismiss(event.notification).catch(() => {
          trace("click-dismiss-failed");
        }),
      );
      if (probe.variant !== "v6" && probe.variant !== "v6a" && probe.variant !== "v7") {
        scope.waitUntil(
          openNotificationTarget(self.clients, self.location.origin, { url: probePath }, trace, {
            localTrace: trace,
          }).catch(() => {
            trace("click-failed");
          }),
        );
      }
      return;
    }
    const local = shared !== undefined || RIME_NOTIFICATION_PROBE;
    scope.waitUntil(
      notifier.dismiss(event.notification).catch(() => {
        if (local) diagnostics.local("click-dismiss-failed", { attempt });
      }),
    );
    scope.waitUntil(collect());
    const data: unknown = event.notification.data;
    const target =
      data !== null && typeof data === "object" && "url" in data
        ? confirmationTarget(data.url, self.location.origin)
        : null;
    const origin = self.location.origin;
    const nativeTarget = "navigate" in event.notification ? event.notification.navigate : undefined;
    const tag = event.notification.tag;
    const taggedJob = notificationJob(tag);
    const notice = noticeKind(
      data,
      tag,
      (typeof nativeTarget === "string" && nativeTarget.startsWith(origin + "/#approve&")) ||
        event.notification.requireInteraction,
    );
    const stamp = notificationStamp(event.notification);
    const details = {
      notice,
      ...(taggedJob !== undefined && { job: taggedJob }),
      ...(stamp !== null && { instance: stamp.instance }),
    };
    diagnostics.local("notification-tapped", { ...details, attempt: stamp?.attempt ?? attempt });
    scope.waitUntil(
      traceWindows(self.clients, diagnostics, "click-windows", attempt, { ...details, run }),
    );
    if (
      nativeTarget === origin + "/" ||
      (typeof nativeTarget === "string" &&
        target !== null &&
        nativeTarget === confirmationFragment(target.pathname + target.search, origin)?.href)
    )
      return;
    const query = target === null ? null : parseConfirmQuery(target.searchParams);
    scope.waitUntil(
      observed(
        scope,
        openNotificationTarget(
          self.clients,
          self.location.origin,
          data,
          (step) => {
            diagnostics.record(step, attempt);
          },
          {
            shared: shared !== undefined,
            ...(shared !== undefined && { currentRoute: currentConfirmationRoute }),
            ...(clickHints !== undefined && {
              broadcast: (clientId, hint) => clickHints.wake(clientId, hint),
            }),
            ...(local && {
              localTrace: (step, count) => {
                diagnostics.local(step, {
                  attempt,
                  ...(query === null ? {} : { job: query.jobId }),
                  ...(count === undefined ? {} : { count }),
                });
              },
            }),
          },
        ).catch(() => {
          diagnostics.record("click-failed", attempt);
        }),
      ),
    );
    if (shared !== undefined && query !== null)
      waitForShared(
        scope,
        observed(
          scope,
          shared.resume(query.accountId, query.jobId).catch((error: unknown) => {
            diagnostics.local("click-resume-failed", { attempt, job: query.jobId });
            observer.report("approval.resume", error);
          }),
        ),
        collectShared,
      );
  }
}
