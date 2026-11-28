// oxlint-disable import/max-dependencies, eslint/max-lines -- shared wakeups, projection and notifications share lock tenure
import type { JobOutcome, PushMessage } from "@rime/api-types";
import type { Jobs } from "../signer/jobs.ts";
import { isApiError } from "../signer/jobs.ts";
import { current, finalize } from "../signer/ledger.ts";
import { sharedChoice } from "../signer/shared-ledger.ts";
import { NoReply } from "../signer/request.ts";
import type { PushResult, Signer } from "../signer/index.ts";
import type { PermissionLog } from "../sync/index.ts";
import type { PermissionSnapshot } from "../sync/types.ts";
import { approvalKey } from "../sync/shared-state.ts";
import { openOutcome } from "../sync/reconcile.ts";
import { isRecord } from "../api/error.ts";
import { confirmUrl, jobLockName } from "../ui/confirm-contract.ts";
import { notify, type StageNotifier } from "../signer/stage.ts";
import type { DbSource } from "../storage/index.ts";
import type { WorkerDeps } from "./handler-types.ts";
import { jobNotice, jobTag, NOTICE_SHARED_JOB } from "./notice.ts";
import { sharedNoticeBody } from "./notice-body.ts";
import { notificationStamp, type NotificationCleanup } from "./notification-cleanup.ts";
import { NotificationMailbox, notificationSettings } from "./notification-mailbox.ts";
import { SharedMailbox } from "./shared-mailbox.ts";
import { Tenure } from "./tenure.ts";
import { either } from "./transport.ts";
import type { LocalEvent, WorkerEvent } from "./diagnostics.ts";

type JobPush = Extract<PushMessage, { type: "job" }>;
const NOTIFICATION_LOOKUP_MS = 250;
const NOTIFICATION_STORAGE_MS = 100;
const PUSH_LOCK_RETRIES = 3;
const PUSH_LOCK_DELAY_MS = 100;
const temporaryTag = (tag: string) => `${tag}:temporary`;

export interface SharedSession {
  account: string;
  device: string;
  jobs: Jobs;
  log: PermissionLog;
  run: Signer["handleShared"];
  close(): void;
}

type OpenShared = (
  signal: AbortSignal,
  releaseSignal: AbortSignal,
  release: () => void,
) => Promise<SharedSession | null>;

interface SharedWorkerOptions {
  db: DbSource;
  open: OpenShared;
  locks: WorkerDeps["locks"];
  notifier: NotificationCleanup;
  syncClock: WorkerDeps["syncClock"];
  changed(account: string, job: string, signal: AbortSignal): Promise<void>;
  report?: WorkerDeps["report"];
  /** Value-free stage notifications for observability; never changes the flow. */
  stage?: StageNotifier;
  diagnostic?(
    event: LocalEvent | WorkerEvent,
    job: string,
    details?: { attempt?: string; count?: number },
  ): void;
}

export class SharedWorker {
  private readonly mailbox: SharedMailbox;
  private readonly notifications: NotificationMailbox;
  private readonly notificationFailures = new Set<string>();
  private readonly presentations = new Map<string, Promise<void>>();
  private readonly ticks = new Map<string, Promise<void>>();
  private readonly held = new Map<string, number>();

  constructor(private readonly options: SharedWorkerOptions) {
    this.mailbox = new SharedMailbox(options.db);
    this.notifications = new NotificationMailbox(options.db);
  }

  async push(
    { account_id: account, job_id: job, deadline }: JobPush,
    keepAlive?: (cleanup: Promise<void>) => void,
  ): Promise<void> {
    const tag = jobTag(account, job);
    const instance = crypto.randomUUID();
    this.options.diagnostic?.("push-received", job, { attempt: instance });
    await this.present(tag, () =>
      this.showDelivery(account, job, deadline, instance, keepAlive),
    ).catch((error: unknown) => this.options.report?.("notification.delivery", error));
    await this.options.syncClock();
    await this.job(account, job, true);
  }

  private async showDelivery(
    account: string,
    job: string,
    deadline: number,
    instance: string,
    keepAlive?: (cleanup: Promise<void>) => void,
  ): Promise<void> {
    const tag = jobTag(account, job);
    const spec = jobNotice(account, job, deadline, false);
    spec.options.body = NOTICE_SHARED_JOB;
    spec.options.renotify = false;
    const attempt = { attempt: instance };
    const shown = await this.currentNotice(tag, (event, count) =>
      this.options.diagnostic?.(event, job, {
        ...attempt,
        ...(count === undefined ? {} : { count }),
      }),
    );
    const ids = { account, job };
    const replaced =
      shown === null
        ? null
        : await this.withNotificationStorage(
            (signal) => this.recordReplacement(ids, shown, instance, signal),
            (event) => this.options.diagnostic?.(event, job, attempt),
          );
    const reserve = () => this.options.notifier.reserve(instance).catch(() => {});
    if (replaced === null) spec.options.tag = temporaryTag(tag);
    if (replaced !== true) {
      const cleanup = reserve();
      keepAlive?.(cleanup);
    }
    await this.show(spec, job, replaced === null ? "temporary" : "general", instance);
    if (replaced === true) {
      // A terminal projection can invalidate the record while the OS displays
      // the replacement. An unknown result leaves reconciliation to later wakes.
      const cleanup = this.withNotificationStorage(
        async (signal) =>
          (await this.notifications.replacementFor(ids, signal))?.instance === instance,
      ).then((stillCurrent) => (stillCurrent === false ? reserve() : undefined));
      keepAlive?.(cleanup);
    }
  }

  private async recordReplacement(
    ids: { account: string; job: string },
    shown: Awaited<ReturnType<NotificationCleanup["current"]>>,
    instance: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const previous = await this.notifications.replacementFor(ids, signal);
    const stamp = shown.map((notice) => notificationStamp(notice)).find((value) => value !== null);
    const observed =
      stamp?.fence === undefined ? undefined : { original: stamp.instance, fence: stamp.fence };
    const carried =
      stamp &&
      previous &&
      (stamp.instance === previous.instance || stamp.instance === previous.previous)
        ? { original: previous.original, fence: previous.fence, previous: stamp.instance }
        : undefined;
    const entry = observed ?? carried;
    if (entry === undefined) return false;
    // Keep the active notice until the replacement is durably recorded.
    signal.throwIfAborted();
    await this.notifications.replace(ids, { ...entry, instance }, signal);
    return true;
  }

  private async withNotificationStorage<T>(
    action: (signal: AbortSignal) => Promise<T>,
    trace?: (event: "notice-storage-timeout" | "notice-storage-failed") => void,
  ): Promise<T | null> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        trace?.("notice-storage-timeout");
        resolve(null);
        controller.abort();
      }, NOTIFICATION_STORAGE_MS);
    });
    try {
      return await Promise.race([action(controller.signal), timeout]);
    } catch {
      trace?.("notice-storage-failed");
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private present(tag: string, action: () => Promise<void>): Promise<void> {
    const operation = (this.presentations.get(tag) ?? Promise.resolve())
      .catch(() => {})
      .then(action)
      .finally(() => {
        if (this.presentations.get(tag) === operation) this.presentations.delete(tag);
      });
    this.presentations.set(tag, operation);
    return operation;
  }

  private async currentNotice(
    tag?: string,
    trace?: (
      event: "notice-lookup-ok" | "notice-lookup-timeout" | "notice-lookup-failed",
      count?: number,
    ) => void,
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fallback = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        trace?.("notice-lookup-timeout");
        resolve(null);
      }, NOTIFICATION_LOOKUP_MS);
    });
    try {
      const shown = await Promise.race([this.options.notifier.current(tag), fallback]);
      if (shown !== null) trace?.("notice-lookup-ok", shown.length);
      return shown;
    } catch {
      trace?.("notice-lookup-failed");
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async cleanup(): Promise<void> {
    try {
      const intents = await this.notifications.cleanups();
      if (intents.length === 0) return;
      const shown = await this.currentNotice();
      if (shown === null) return;
      await Promise.all(
        intents.map(async (intent) => {
          const tag = jobTag(intent.account, intent.job);
          await Promise.all(
            shown
              .filter((notice) => {
                if (notice.tag !== tag && notice.tag !== temporaryTag(tag)) return false;
                const stamp = notificationStamp(notice);
                return (
                  stamp !== null &&
                  !stamp.automatic &&
                  stamp.shownAt <= intent.through &&
                  (intent.fence === undefined ||
                    stamp.fence === undefined ||
                    stamp.fence <= intent.fence)
                );
              })
              .map((notice) => this.options.notifier.dismiss(notice)),
          );
          await this.notifications.finishCleanup(intent);
        }),
      );
    } catch (error) {
      this.options.report?.("notification.cleanup", error);
    }
  }

  tick(account: string): Promise<void> {
    const running = this.ticks.get(account);
    if (running !== undefined) return running;
    const operation = this.scan(account)
      .catch((error: unknown) => {
        this.options.report?.("approval.tick", error);
      })
      .finally(() => {
        this.ticks.delete(account);
      });
    this.ticks.set(account, operation);
    return operation;
  }

  async resume(account: string, job: string): Promise<void> {
    this.options.diagnostic?.("resume", job);
    await this.options.syncClock();
    await this.job(account, job);
  }

  private async scan(account: string): Promise<void> {
    await this.options.syncClock();
    const jobs = await this.bounded(async (session, signal) => {
      if (session.account !== account) return [];
      const snapshot = await current(session.log);
      const local = await this.mailbox.list(account, session.device, signal);
      const pending = [...(snapshot.shared?.pendingApprovals.values() ?? [])]
        .filter(
          ({ record }) =>
            record.validUntilMax >= session.jobs.api.now() &&
            snapshot.shared?.history.has(record.jobId) !== true,
        )
        .map(({ record }) => record.jobId);
      return [...new Set([...local.map(({ job }) => job), ...pending])];
    });
    /* oxlint-disable eslint/no-await-in-loop -- each job has its own lock and bounded tenure */
    for (const job of jobs ?? []) await this.job(account, job);
    /* oxlint-enable eslint/no-await-in-loop */
  }

  private async job(account: string, job: string, delivered = false): Promise<void> {
    try {
      const attempts = delivered ? PUSH_LOCK_RETRIES + 1 : 1;
      // oxlint-disable eslint/no-await-in-loop -- give a colliding push a short, bounded wait
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt !== 0)
          await new Promise<void>((resolve) => {
            setTimeout(resolve, PUSH_LOCK_DELAY_MS);
          });
        const acquired = await this.options.locks.request(
          jobLockName(account, job),
          { ifAvailable: true },
          async (lock) => {
            if (lock === null) return false;
            await this.bounded(async (session, signal) => {
              if (session.account !== account) return;
              const outcome = await session.jobs.outcome(job);
              signal.throwIfAborted();
              await this.process(session, outcome, delivered, signal);
            });
            return true;
          },
        );
        if (acquired) return;
      }
      // oxlint-enable eslint/no-await-in-loop
    } catch (error) {
      this.options.diagnostic?.("job-failed", job);
      this.options.report?.("approval.job", error);
    }
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- one verified outcome governs the projection and claim
  private async process(
    session: SharedSession,
    outcome: JobOutcome,
    delivered: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const { account, device, jobs, log } = session;
    const job = outcome.job_id;
    const wait = outcome.approval;
    if (wait === undefined || !openOutcome(outcome)) {
      if (outcome.state === "open" && delivered) {
        const result = await session.run(outcome);
        await this.after(session, outcome, result, delivered, signal);
      } else if (outcome.state !== "open") {
        await this.project(session, outcome, undefined, signal);
        await finalize(log, jobs, job);
      }
      return;
    }
    await this.withNotificationStorage(async (storageSignal) => {
      const ids = { account, job };
      const journalSignal = either(signal, storageSignal);
      const replacement = await this.notifications.replacementFor(ids, journalSignal);
      if (replacement !== undefined && replacement.fence !== wait.fence)
        await this.notifications.forgetReplacement(ids, replacement.instance, journalSignal);
    });
    signal.throwIfAborted();
    let snapshot = await current(log);
    const pending = this.pending(snapshot, outcome);
    if (pending === undefined) {
      await this.project(session, outcome, undefined, signal);
      return;
    }
    const key = approvalKey(pending.record);
    const row = await this.mailbox.read({ account, device, job }, signal);
    const select = (from: PermissionSnapshot) =>
      sharedChoice(
        from,
        pending.record,
        outcome,
        pending.record.displayHash,
        { version: 2 },
        jobs.api.now(),
      );
    let selected = select(snapshot);
    if (
      selected.kind === "waiting" &&
      row?.phase === "submitted" &&
      row.selection !== undefined &&
      row.fence === wait.fence &&
      row.digest === pending.record.displayHash &&
      wait.deadline > jobs.api.now() &&
      outcome.state === "awaiting_approval"
    ) {
      const { jobId, approvalFence, displayHash, client, requestHash, requestId } = pending.record;
      const record = {
        kind: "approval_choice",
        jobId,
        approvalFence,
        displayHash,
        client,
        requestHash,
        requestId,
        pendingSeq: pending.originSeq,
        pendingAuthor: pending.author,
        ...row.selection,
      } as const;
      this.options.diagnostic?.("decide", job);
      let reply = await log.appendApproval?.(snapshot, record);
      if (reply === undefined) throw new NoReply();
      if (reply.result === "behind") {
        snapshot = await current(log);
        if (select(snapshot).kind === "waiting" && wait.deadline > jobs.api.now())
          reply = await log.appendApproval?.(snapshot, record);
        else reply = undefined;
      }
      if (reply !== undefined && reply.result !== "appended" && reply.result !== "tag_taken")
        throw new NoReply();
      snapshot = await current(log);
      selected = select(snapshot);
    }

    if (wait.deadline <= jobs.api.now()) {
      await this.project(session, outcome, undefined, signal);
      return;
    }
    if (selected.kind === "reconfirm") {
      await this.project(session, outcome, undefined, signal);
    } else {
      await this.project(
        session,
        outcome,
        selected.kind === "ready" ? snapshot.shared?.choices.get(key)?.author : undefined,
        signal,
        snapshot,
      );
      if (selected.kind === "waiting") await this.showApproval(session, outcome, signal);
    }
    if (selected.kind === "waiting") return;
    const remaining = this.held.get(job);
    if (
      outcome.state === "open" &&
      remaining !== undefined &&
      outcome.lease_expires_at !== undefined &&
      jobs.api.now() < Math.min(remaining, outcome.lease_expires_at)
    )
      return;
    try {
      const result = await session.run(outcome);
      this.held.delete(job);
      await this.after(session, outcome, result, delivered, signal);
    } catch (error) {
      if (
        isApiError(error, "conflict") &&
        isRecord(error) &&
        typeof error["retry_after_ms"] === "number"
      )
        this.held.set(job, jobs.api.now() + Math.ceil(error["retry_after_ms"] / 1000));
      throw error;
    }
  }

  private pending(snapshot: PermissionSnapshot, { approval, job_id: jobId }: JobOutcome) {
    return approval === undefined
      ? undefined
      : snapshot.shared?.pendingApprovals.get(
          approvalKey({ jobId, approvalFence: approval.fence }),
        );
  }

  private async after(
    session: SharedSession,
    previous: JobOutcome,
    result: PushResult,
    delivered: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    if (result.kind === "released" || result.kind === "ignored") return;
    const outcome = await session.jobs.outcome(previous.job_id);
    const wait = outcome.approval;
    if (result.kind === "deferred" && wait !== undefined) {
      const snapshot = await current(session.log);
      const pending = this.pending(snapshot, outcome);
      if (pending === undefined) return;
      await this.project(session, outcome, undefined, signal, snapshot);
      await this.showApproval(session, outcome, signal);
    } else if (outcome.state !== "open") {
      await this.project(session, outcome, undefined, signal);
      if (
        delivered &&
        result.kind === "completed" &&
        result.automatic === true &&
        outcome.state === "completed" &&
        outcome.response_event_id === result.eventId
      ) {
        const settings = await notificationSettings(this.options.db, signal);
        if (!settings.automatic) return;
        const spec = jobNotice(session.account, previous.job_id, session.jobs.api.now(), false);
        spec.options.body = sharedNoticeBody(settings.details, true, result.client, result.display);
        spec.options.renotify = false;
        spec.options.data = {
          url: confirmUrl(session.account, previous.job_id, session.jobs.api.now()),
          automatic: true,
        };
        signal.throwIfAborted();
        await this.show(spec, previous.job_id, "automatic");
      }
    }
  }

  private async project(
    session: SharedSession,
    outcome: JobOutcome,
    acceptedBy: string | undefined,
    signal: AbortSignal,
    snapshot?: PermissionSnapshot,
  ): Promise<void> {
    const { account, device } = session;
    const pending = snapshot === undefined ? undefined : this.pending(snapshot, outcome);
    const changed = await this.mailbox.project(
      account,
      device,
      outcome,
      pending?.record,
      acceptedBy,
      signal,
      session.jobs.api.origin,
    );
    if (changed) {
      this.options.diagnostic?.(
        pending === undefined
          ? "pending-cleared"
          : acceptedBy === undefined
            ? "pending"
            : "choice-accepted",
        outcome.job_id,
      );
      signal.throwIfAborted();
      await this.options.changed(account, outcome.job_id, signal);
    }
  }

  private async showApproval(
    session: SharedSession,
    outcome: JobOutcome,
    signal: AbortSignal,
  ): Promise<void> {
    await this.present(jobTag(session.account, outcome.job_id), () =>
      this.presentApproval(session, outcome, signal),
    );
  }

  private async presentApproval(
    session: SharedSession,
    outcome: JobOutcome,
    signal: AbortSignal,
  ): Promise<void> {
    const { account, device, jobs } = session;
    const job = outcome.job_id;
    const ids = { account, job };
    const row = await this.mailbox.read({ account, device, job }, signal);
    if (row === undefined || row.phase !== "ready" || row.fence !== outcome.approval?.fence) return;
    const { client, display, deadline, fence } = row;
    const replaced = await this.notifications.replacementFor(ids, signal);
    const settings = await notificationSettings(this.options.db, signal);
    if (replaced?.fence === fence) {
      const shown = await this.currentNotice(jobTag(account, job));
      if (shown === null) return;
      const replacementStillVisible = shown.some((notice) => {
        const stamp = notificationStamp(notice);
        return (
          stamp !== null &&
          (stamp.instance === replaced.instance || stamp.instance === replaced.previous)
        );
      });
      if (!replacementStillVisible) {
        await this.mailbox.markApprovalNotified(row, signal);
        await this.notifications.forgetReplacement(ids, replaced.instance, signal);
        return;
      }
    } else if (row.approvalNotified === true) return;
    const spec = jobNotice(account, job, deadline, true);
    spec.options.body = sharedNoticeBody(settings.details, false, client, display);
    spec.options.renotify = false;
    spec.options.data = {
      url: confirmUrl(account, job, deadline),
      approvalFence: fence,
    };
    signal.throwIfAborted();
    if (deadline <= jobs.api.now()) return this.project(session, outcome, undefined, signal);
    if (!(await this.show(spec, job, "approval"))) return;
    notify(this.options, "approval_requested", job);
    if (replaced !== undefined)
      await this.notifications.forgetReplacement(ids, replaced.instance, signal);
    await this.mailbox.markApprovalNotified(row, signal);
  }

  private async show(
    spec: ReturnType<typeof jobNotice>,
    job: string,
    kind: "general" | "temporary" | "approval" | "automatic",
    instance: string = crypto.randomUUID(),
  ): Promise<boolean> {
    this.options.diagnostic?.(`notice-${kind}`, job, { attempt: instance });
    try {
      await this.options.notifier.show(spec, instance);
      return true;
    } catch (error) {
      this.options.diagnostic?.("notification-failed", job, { attempt: instance });
      // Keep retrying display, but report each failure name only once per worker.
      const name = error instanceof Error ? error.name : "error";
      if (!this.notificationFailures.has(name)) {
        this.notificationFailures.add(name);
        this.options.report?.("notification", error);
      }
      return false;
    }
  }

  private async bounded<T>(
    action: (session: SharedSession, signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    const tenure = new Tenure(2000);
    const controller = new AbortController();
    const cutoff = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      controller.abort();
      tenure.startRelease();
      cutoff.resolve();
    }, 12_000);
    const work = (async () => {
      const session = await this.options.open(
        controller.signal,
        tenure.releaseSignal,
        tenure.startRelease,
      );
      if (session === null) return null;
      try {
        controller.signal.throwIfAborted();
        return await action(session, controller.signal);
      } finally {
        session.close();
      }
    })();
    try {
      const first = await Promise.race([
        work.then((result) => ({ result })),
        cutoff.promise.then(() => null),
        tenure.releaseExpired.then(() => null),
      ]);
      if (first !== null) return first.result ?? undefined;
      controller.abort();
      await Promise.race([work, tenure.expired]);
      return undefined;
    } finally {
      clearTimeout(timer);
      controller.abort();
      tenure.end();
    }
  }
}
