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
import { isRecord } from "../api/error.ts";
import { confirmUrl, jobLockName } from "../ui/confirm-contract.ts";
import { shortKey } from "../ui/client-meta.ts";
import type { DbSource } from "../storage/index.ts";
import type { WorkerDeps } from "./handler-types.ts";
import { jobNotice, jobTag, NOTICE_ASK } from "./notice.ts";
import type { NotificationCleanup } from "./notification-cleanup.ts";
import { notificationSettings, SharedMailbox } from "./shared-mailbox.ts";
import { Tenure } from "./tenure.ts";

type JobPush = Extract<PushMessage, { type: "job" }>;
type Notice = { previousFence: number | undefined };
const NOTIFICATION_LOOKUP_MS = 250;
const PUSH_LOCK_RETRIES = 3;
const PUSH_LOCK_DELAY_MS = 100;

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
}

export class SharedWorker {
  private readonly mailbox: SharedMailbox;
  private readonly notificationFailures = new Set<string>();
  private readonly ticks = new Map<string, Promise<void>>();
  private readonly held = new Map<string, number>();

  constructor(private readonly options: SharedWorkerOptions) {
    this.mailbox = new SharedMailbox(options.db);
  }

  async push({ account_id: account, job_id: job, deadline }: JobPush): Promise<void> {
    const { notifier } = this.options;
    const tag = jobTag(account, job);
    const shown = await this.currentNotice(tag);
    const previous = shown
      .map(({ data }: { data: unknown }) => data)
      .find((data) => isRecord(data) && typeof data["approvalFence"] === "number");
    const instance = crypto.randomUUID();
    const previousFence =
      isRecord(previous) && typeof previous["approvalFence"] === "number"
        ? previous["approvalFence"]
        : undefined;
    const replaced = await this.show(jobNotice(account, job, deadline, false), instance);
    await notifier.close(tag, instance).catch(() => {});
    await this.options.syncClock();
    await this.job(account, job, { previousFence: replaced ? previousFence : undefined });
  }

  private async currentNotice(tag: string) {
    const fallback = Promise.withResolvers<[]>();
    const timer = setTimeout(() => {
      fallback.resolve([]);
    }, NOTIFICATION_LOOKUP_MS);
    try {
      return await Promise.race([
        this.options.notifier.current(tag).catch(() => []),
        fallback.promise,
      ]);
    } finally {
      clearTimeout(timer);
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

  private async job(account: string, job: string, notice?: Notice): Promise<void> {
    try {
      const attempts = notice === undefined ? 1 : PUSH_LOCK_RETRIES + 1;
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
              await this.process(session, outcome, notice, signal);
            });
            return true;
          },
        );
        if (acquired) return;
      }
      // oxlint-enable eslint/no-await-in-loop
    } catch (error) {
      this.options.report?.("approval.job", error);
    }
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- one verified outcome governs the projection and claim
  private async process(
    session: SharedSession,
    outcome: JobOutcome,
    notice: Notice | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const { account, device, jobs, log } = session;
    const job = outcome.job_id;
    const wait = outcome.approval;
    if (wait === undefined) {
      if (outcome.state === "open" && notice !== undefined) {
        const result = await session.run(outcome);
        await this.after(session, outcome, result, notice, signal);
      } else if (outcome.state !== "open") {
        await this.project(session, outcome, undefined, signal);
        await finalize(log, jobs, job);
      }
      return;
    }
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

    if (wait.deadline <= jobs.api.now()) return;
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
      if (selected.kind === "waiting") await this.showApproval(session, outcome, notice, signal);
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
      await this.after(session, outcome, result, notice, signal);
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
    notice: Notice | undefined,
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
      await this.showApproval(session, outcome, notice, signal);
    } else if (outcome.state !== "open") {
      await this.project(session, outcome, undefined, signal);
      if (
        notice !== undefined &&
        result.kind === "completed" &&
        result.automatic === true &&
        outcome.state === "completed" &&
        outcome.response_event_id === result.eventId
      ) {
        const settings = await notificationSettings(this.options.db, signal);
        if (!settings.automatic) return;
        const spec = jobNotice(session.account, previous.job_id, session.jobs.api.now(), false);
        spec.options.body =
          settings.details && result.display !== undefined
            ? `${result.display.appName} · ${operationLabel(result.display.method)}を自動処理しました`
            : "要求を自動処理しました";
        spec.options.renotify = false;
        signal.throwIfAborted();
        await this.show(spec);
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
    if (pending === undefined || acceptedBy !== undefined) {
      signal.throwIfAborted();
      await this.options.notifier
        .closeCurrent(jobTag(account, outcome.job_id), signal)
        .catch(() => {});
    }
    if (changed) {
      signal.throwIfAborted();
      await this.options.changed(account, outcome.job_id, signal);
    }
  }

  private async showApproval(
    session: SharedSession,
    outcome: JobOutcome,
    notice: Notice | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const { account, device, jobs } = session;
    const job = outcome.job_id;
    const row = await this.mailbox.read({ account, device, job }, signal);
    // A late push may replace a visible approval notice. A previously dismissed
    // notice has no visible fence to restore.
    if (
      row === undefined ||
      row.phase !== "ready" ||
      row.fence !== outcome.approval?.fence ||
      row.deadline <= jobs.api.now() ||
      (row.approvalNotified === true && notice?.previousFence !== row.fence)
    )
      return;
    const { client, display, deadline, fence } = row;
    const settings = await notificationSettings(this.options.db, signal);
    const spec = jobNotice(account, job, deadline, true);
    spec.options.body = settings.details
      ? `${shortKey(client)} · ${operationLabel(display.method)}の承認が必要です`
      : NOTICE_ASK;
    spec.options.renotify = false;
    spec.options.data = {
      url: confirmUrl(account, job, deadline),
      approvalFence: fence,
    };
    signal.throwIfAborted();
    if (await this.show(spec)) await this.mailbox.markApprovalNotified(row, signal);
  }

  private async show(spec: ReturnType<typeof jobNotice>, instance?: string): Promise<boolean> {
    try {
      await this.options.notifier.show(spec, instance);
      return true;
    } catch (error) {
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

function operationLabel(method: string): string {
  if (method === "sign_event") return "署名";
  if (method.endsWith("_encrypt")) return "暗号化";
  if (method.endsWith("_decrypt")) return "復号";
  if (method === "connect") return "接続";
  return "要求";
}
