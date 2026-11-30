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
import { confirmUrl } from "../ui/confirm-contract.ts";
import { notify, type StageNotifier } from "../signer/stage.ts";
import {
  fenceJob,
  withJobWriter,
  type CurrentDeviceRef,
  type DbSource,
  type JobWriter,
} from "../storage/index.ts";
import type { WorkerDeps } from "./handler-types.ts";
import {
  jobNotice,
  jobTag,
  NOTICE_APPROVAL_FALLBACK,
  NOTICE_SHARED_JOB,
  UPDATE_TAG,
  updateNotice,
  type NoticeSpec,
} from "./notice.ts";
import { sharedNoticeBody } from "./notice-body.ts";
import {
  notificationStamp,
  type NoticeReason,
  type NotificationCleanup,
} from "./notification-cleanup.ts";
import { NotificationMailbox, notificationSettings } from "./notification-mailbox.ts";
import { SharedMailbox, type SharedApprovalRow } from "./shared-mailbox.ts";
import { Tenure } from "./tenure.ts";
import {
  NOTICE_BUDGET,
  NOTICE_DEADLINE,
  observeNoticeOverlap,
  type CommonReason,
  type Request,
  type NoticeInstance,
} from "./notification-arbiter.ts";
import { PushNotice, type NoticeLease, type PreparedNotice } from "./push-notice.ts";
import { either } from "./transport.ts";
import type { LocalEvent, WorkerEvent } from "./diagnostics.ts";

type JobPush = Extract<PushMessage, { type: "job" }>;
const NOTIFICATION_LOOKUP_MS = 250;
const NOTIFICATION_STORAGE_MS = 100;
const PUSH_LOCK_RETRIES = 3;
const PUSH_LOCK_DELAY_MS = 100;
const REPLACEMENT_TAG = /^rime-job:([0-9a-f]{64}):([0-9a-f]{64})$/u;
const noticeDeadlinePassed = new Error("notice_deadline_passed");
const temporaryTag = (tag: string) => `${tag}:temporary`;
type NoticeOwner = { account: string; job: string };
type Displayed = Awaited<ReturnType<NotificationCleanup["current"]>>;
type JobNoticeSnapshot = { notices: Displayed; common: Displayed };
type JobNoticeLookup =
  | JobNoticeSnapshot
  | { reason: "lookup-unavailable" | "storage-unavailable" | "prior-pending" };

interface Delivery {
  instance: string;
  arbiter: PushNotice;
  confirming: Promise<boolean>;
  until: number;
  fallback?: "update";
  verified?: boolean;
  silent?: boolean;
  lookupReason?: NoticeReason;
  keep: (work: Promise<unknown>) => void;
  commonInstance?: string;
  foreground?: Promise<void>;
}

interface ApprovalPreparation extends PreparedNotice {
  show(request?: Readonly<Request>): Promise<boolean>;
}

export interface SharedSession {
  account: string;
  device: string;
  jobs: Jobs;
  log: PermissionLog;
  /** Observed with the pairing identity that opened `log`; a later job fence must use the same reference. */
  current?: CurrentDeviceRef;
  writer?: JobWriter;
  run: Signer["handleShared"];
  close(): void;
}

export const jobFenceRejected = new Error("job_fence_rejected");

type OpenShared = (
  signal: AbortSignal,
  releaseSignal: AbortSignal,
  release: () => void,
  writer?: JobWriter,
) => Promise<SharedSession | null>;

interface SharedWorkerOptions {
  db: DbSource;
  open: OpenShared;
  locks: WorkerDeps["locks"];
  notifier: NotificationCleanup;
  syncClock: WorkerDeps["syncClock"];
  origin?: string;
  now?: () => number;
  changed(account: string, job: string, signal: AbortSignal): Promise<void>;
  confirming?(account: string, job: string): Promise<boolean>;
  report?: WorkerDeps["report"];
  /** Value-free stage notifications for observability; never changes the flow. */
  stage?: StageNotifier;
  diagnostic?(
    event: LocalEvent | WorkerEvent,
    job: string,
    details?: {
      attempt?: string;
      count?: number;
      instance?: string;
      request?: string;
      reason?: string;
      at?: number;
      overlapStart?: number;
    },
  ): void;
}

export class SharedWorker {
  private readonly mailbox: SharedMailbox;
  private readonly notifications: NotificationMailbox;
  private readonly notificationFailures = new Set<string>();
  private readonly approvalWrites = new Map<string, Promise<void>>();
  private readonly presentations = new Map<string, Promise<void>>();
  private readonly ticks = new Map<string, Promise<void>>();
  private readonly held = new Map<string, number>();

  constructor(private readonly options: SharedWorkerOptions) {
    this.mailbox = new SharedMailbox(options.db);
    this.notifications = new NotificationMailbox(options.db);
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- wire one delivery to one arbiter
  async push(
    { account_id: account, job_id: job, deadline }: JobPush,
    keepAlive?: (cleanup: Promise<void>) => void,
  ): Promise<void> {
    const ids = { account, job };
    const tag = jobTag(account, job);
    const instance = crypto.randomUUID();
    const started = Date.now();
    const remaining = deadline - (this.options.now?.() ?? started / 1000);
    const until = started + NOTICE_DEADLINE;
    const keep = (work: Promise<unknown>) => {
      const settle = async () => {
        await Promise.allSettled([work]);
      };
      const settled = settle();
      try {
        keepAlive?.(settled);
      } catch {
        // A display may settle after its push event has ended.
      }
    };
    const arbiter = new PushNotice(instance, started, started + remaining * 1000, {
      common: (request) => this.showCommon(ids, delivery, request),
      reserveCommon: (by, request) => {
        const id = delivery.commonInstance;
        return id === undefined
          ? Promise.resolve()
          : this.reserveRequest(delivery, job, id, by, request);
      },
      closeLegacy: (by) => this.closeLegacy(tag, by),
      waitOver: ({ status, reason }) => {
        if (status !== "shown")
          this.options.diagnostic?.(
            status === "pending" ? "notice-push-pending" : "notice-push-unshown",
            job,
            { attempt: instance, ...(reason === undefined ? {} : { reason }) },
          );
      },
      shown: () => {
        keep(this.observeOverlap(ids));
      },
      diagnose: ({ type }) => {
        this.options.diagnostic?.(
          type === "r2d-late" ? "notice-r2d-late" : "notice-legacy-overlap",
          job,
          { attempt: instance, reason: type },
        );
      },
    });
    const confirming = this.confirming(account, job);
    const delivery: Delivery = { instance, until, confirming, arbiter, keep };
    if (remaining <= 0) delivery.fallback = "update";
    this.options.diagnostic?.("push-received", job, { attempt: instance });
    // Start ownership storage now. Register its wait after the SW has
    // registered its push -> tick chain and the independent telemetry wait.
    const owner = this.notifications.recordPush(ids, instance, until);
    queueMicrotask(() => {
      keep(owner);
    });
    let fallback: Promise<void> | undefined;
    const ensureNotice = () => (fallback ??= this.ensureDelivery(account, job, deadline, delivery));
    const timer = setTimeout(() => void ensureNotice(), NOTICE_BUDGET);
    try {
      await this.options.syncClock();
      await this.job(account, job, delivery);
    } catch (error) {
      this.options.report?.("approval.push", error);
    } finally {
      clearTimeout(timer);
      await ensureNotice();
      await arbiter.waiting;
      await this.within(arbiter.settleFinal(), Math.max(0, until - Date.now()));
    }
  }

  private async ensureDelivery(
    account: string,
    job: string,
    deadline: number,
    delivery: Delivery,
  ): Promise<void> {
    const foreground = await delivery.confirming;
    if (foreground) return this.foregroundNotice({ account, job }, delivery);
    if (delivery.fallback === "update") {
      delivery.arbiter.dispatch({ type: "common", reason: "intent" });
      return;
    }
    delivery.arbiter.candidate("general", (lease) =>
      this.prepareInTurn(jobTag(account, job), lease, (release) =>
        this.showDelivery(account, job, deadline, delivery, lease, release),
      ),
    );
    delivery.arbiter.dispatch({ type: "fallback", preparing: true });
  }

  private foregroundNotice({ account, job }: NoticeOwner, delivery: Delivery): Promise<void> {
    return (delivery.foreground ??= (async () => {
      const lookup = await this.jobNotices(
        jobTag(account, job),
        job,
        delivery.instance,
        delivery.arbiter,
      );
      delivery.verified = true;
      delivery.silent =
        "notices" in lookup && (await this.replacementFor({ account, job })) !== null;
      delivery.arbiter.dispatch({ type: "foreground" });
    })());
  }

  private async closeLegacy(tag: string, by: number): Promise<boolean> {
    const signal = AbortSignal.timeout(Math.max(0, by - Date.now()));
    if (Date.now() >= by) return false;
    const old = await this.options.notifier.current(temporaryTag(tag));
    signal.throwIfAborted();
    await Promise.all(old.map((notice) => this.options.notifier.retire(notice, { signal })));
    signal.throwIfAborted();
    return (await this.options.notifier.current(temporaryTag(tag))).length === 0;
  }

  // The tag turn covers preparation and handing the request to the arbiter.
  private prepareInTurn(
    tag: string,
    lease: NoticeLease,
    prepare: (release: () => void) => Promise<PreparedNotice | CommonReason>,
  ): Promise<PreparedNotice | CommonReason> {
    const ready = Promise.withResolvers<PreparedNotice | CommonReason>();
    const handedOff = Promise.withResolvers<void>();
    void this.present(tag, async () => {
      lease.check();
      const value = await prepare(handedOff.resolve);
      ready.resolve(value);
      if (typeof value !== "string") await handedOff.promise;
    }).catch(ready.reject);
    return ready.promise;
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- keep the durable journal and OS replacement ordered
  private async showDelivery(
    account: string,
    job: string,
    deadline: number,
    delivery: Delivery,
    lease: NoticeLease,
    release: () => void,
  ): Promise<PreparedNotice | CommonReason> {
    const ids = { account, job };
    const tag = jobTag(account, job);
    const instance = crypto.randomUUID();
    const lookup = await this.jobNotices(tag, job, delivery.instance, delivery.arbiter);
    lease.check();
    if ("reason" in lookup) return this.substitute(delivery, lookup.reason);
    const initial = lookup.notices;
    if (initial.some((notice) => notificationStamp(notice)?.automatic === true)) return "unsafe";
    if (initial.length > 1) {
      await this.clearForDisplay(initial, tag, job, {
        instance: delivery.instance,
        signal: lease.signal,
        protectExisting: true,
        check: lease.check,
      });
      return "unsafe";
    }
    let replacement = await this.withNotificationStorage(
      (signal) => this.recordReplacement(ids, initial, instance, either(signal, lease.signal)),
      (event) => this.options.diagnostic?.(event, job, { attempt: delivery.instance }),
    );
    if (replacement === null || replacement === "blocked") return "unsafe";
    let attemptedClose = false;
    let retainJournal = false;
    let handedOff = false;
    const undo = async () => {
      if (replacement !== "recorded" || retainJournal) return;
      await this.withNotificationStorage((signal) =>
        attemptedClose
          ? this.notifications.restoreReplacement(ids, instance, signal)
          : this.notifications.forgetReplacement(ids, instance, signal),
      );
    };
    try {
      lease.check();
      let shown = initial;
      if (replacement === "recorded") {
        const recheck = await this.jobNotices(tag, job, delivery.instance, delivery.arbiter);
        lease.check();
        if ("reason" in recheck) {
          retainJournal = true;
          return this.substitute(delivery, recheck.reason);
        }
        const first = initial[0];
        const original = first === undefined ? undefined : notificationStamp(first)?.instance;
        if (!recheck.notices.some((notice) => notificationStamp(notice)?.instance === original)) {
          await undo();
          replacement = "unneeded";
          if (recheck.notices.length > 0) return "unsafe";
        }
        shown = recheck.notices;
      }
      if (shown.length > 0) {
        attemptedClose = true;
        const cleared = await this.clearForDisplay(shown, tag, job, {
          instance: delivery.instance,
          signal: lease.signal,
          protectExisting: true,
          check: lease.check,
        });
        lease.check();
        if (cleared !== true)
          return this.substitute(delivery, cleared === null ? "lookup-unavailable" : "no-slot");
      }
      const spec = jobNotice(account, job, deadline, false);
      spec.options.body = NOTICE_SHARED_JOB;
      spec.options.renotify = false;
      spec.options.data =
        replacement === "recorded"
          ? { url: confirmUrl(account, job, deadline), approvalReplacement: true }
          : { url: "/" };
      const prepared = await this.prepareJob(
        spec,
        job,
        "general",
        instance,
        delivery,
        lease,
        release,
        undo,
        () => {
          if (replacement !== "recorded") return Promise.resolve();
          delivery.keep(
            this.replacementLive(ids, instance).then((live) =>
              live === false ? this.options.notifier.reserve(instance) : undefined,
            ),
          );
          return Promise.resolve();
        },
      );
      handedOff = typeof prepared !== "string";
      return prepared;
    } finally {
      // The issue callback owns a successful preparation and its replacement.
      if (!handedOff) await undo();
    }
  }

  private substitute(delivery: Delivery, reason: NoticeReason): CommonReason {
    delivery.lookupReason = reason;
    if (reason === "prior-pending") return "blocked";
    if (reason === "lookup-unavailable" || reason === "storage-unavailable") return "unknown";
    return "unsafe";
  }

  private async confirming(account: string, job: string): Promise<boolean> {
    try {
      return (await this.options.confirming?.(account, job)) === true;
    } catch {
      return false;
    }
  }

  private showCommon(
    ids: { account: string; job: string },
    delivery: Delivery,
    request: Readonly<Request>,
  ): Promise<boolean> {
    const spec = updateNotice();
    if (delivery.fallback === "update") {
      delete spec.options.data;
      spec.options.silent = true;
    } else {
      spec.options.body = delivery.verified === true ? NOTICE_APPROVAL_FALLBACK : NOTICE_SHARED_JOB;
      if (delivery.silent === true) spec.options.silent = true;
    }
    spec.options.renotify = false;
    const instance = crypto.randomUUID();
    delivery.commonInstance = instance;
    return this.show(spec, ids.job, "temporary", instance, {
      attempt: delivery.instance,
      reason: delivery.lookupReason ?? request.reason ?? "common",
      commonReason: request.reason,
      request: request.id,
      temporary: true,
      reservedByCaller: true,
      beforeIssue: () => {
        if (Date.now() >= delivery.until) throw noticeDeadlinePassed;
      },
    });
  }

  private async reserveRequest(
    delivery: Delivery,
    job: string,
    instance: string,
    by: number,
    request: Readonly<Request>,
  ): Promise<void> {
    let result: "stored" | "rejected" | "timeout";
    try {
      const reserved = await this.within(
        this.options.notifier.reserve(instance),
        Math.max(0, by - Date.now()),
      );
      result = reserved === null ? "timeout" : "stored";
    } catch {
      result = "rejected";
    }
    delivery.arbiter.dispatch({ type: "reservation", id: request.id, result });
    if (result !== "stored")
      this.options.diagnostic?.(
        result === "timeout" ? "notice-storage-timeout" : "notice-storage-failed",
        job,
        { attempt: delivery.instance, instance, request: request.id },
      );
  }

  private async ownsCommon(ids: NoticeOwner, notice: Displayed[number]) {
    const stamp = notificationStamp(notice);
    if (notice.tag !== UPDATE_TAG || stamp?.attempt === undefined) return false;
    return (await this.notifications.pushDeadline(ids, stamp.attempt)) !== undefined;
  }

  private async closeOwnedCommon(ids: NoticeOwner, signal: AbortSignal): Promise<void> {
    const budget = new AbortController();
    const active = either(signal, budget.signal);
    const close = async () => {
      const listed = await this.options.notifier.current(UPDATE_TAG);
      const owned = await Promise.all(
        listed.map(async (notice) =>
          notificationStamp(notice)?.commonReason !== "intent" &&
          (await this.ownsCommon(ids, notice))
            ? notice
            : undefined,
        ),
      );
      active.throwIfAborted();
      const retiring = owned.filter((notice) => notice !== undefined);
      if (retiring.length === 0) return;
      await Promise.all(
        retiring.map((notice) => this.options.notifier.retire(notice, { signal: active })),
      );
      // The OS can accept close() yet leave the individual visible. The wake
      // uses its own listing to check capacity and record any overlap.
      await this.options.notifier.current(UPDATE_TAG);
    };
    try {
      await this.within(
        close().catch(() => {}),
        NOTIFICATION_LOOKUP_MS,
      );
    } finally {
      budget.abort();
    }
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- emit overlap and late visibility from the same OS snapshot
  private async observeOverlap(ids: NoticeOwner, listed?: Displayed): Promise<void> {
    const at = Date.now();
    const tag = jobTag(ids.account, ids.job);
    const visible = listed ?? (await this.currentNotice());
    if (visible === null) return;
    const instances: NoticeInstance[] = [];
    await Promise.all(
      visible.map(async (notice) => {
        const stamp = notificationStamp(notice);
        if (notice.tag === tag || notice.tag === temporaryTag(tag)) {
          instances.push({
            id: stamp?.instance ?? notice.tag,
            slot: notice.tag === tag ? "T" : "legacy",
            push: stamp?.attempt,
            request: stamp?.request,
          });
        } else if (stamp !== null && (await this.ownsCommon(ids, notice))) {
          instances.push({
            id: stamp.instance,
            slot: "U",
            push: stamp.attempt,
            request: stamp.request,
          });
        }
      }),
    );
    await Promise.all(
      instances.map(async ({ id, push, request, slot }) => {
        if (push === undefined || request === undefined) return;
        const deadline = await this.notifications.pushDeadline(ids, push);
        if (deadline === undefined || !(await this.notifications.firstVisibility(ids, id))) return;
        if (at >= deadline)
          this.options.diagnostic?.("notice-shown-late", ids.job, {
            attempt: push,
            instance: id,
            request,
            reason: slot,
            at,
          });
      }),
    );
    const records = await this.notifications.observeOverlap(ids, at, (active) =>
      observeNoticeOverlap(active, at, instances),
    );
    for (const record of records) {
      for (const notice of record.instances)
        this.options.diagnostic?.(record.code, ids.job, {
          ...(notice.push === undefined ? {} : { attempt: notice.push }),
          ...(notice.request === undefined ? {} : { request: notice.request }),
          ...(notice.slot === "legacy" && notice.id === temporaryTag(tag)
            ? {}
            : { instance: notice.id }),
          count: instances.length,
          at: record.end ?? at,
          overlapStart: record.start,
          reason: notice.slot,
        });
    }
  }

  async observeNotifications(): Promise<void> {
    try {
      const listed = await this.currentNotice();
      if (listed === null) return;
      const active = await this.notifications.overlapJobs();
      const jobs = new Map(active.map((ids) => [jobTag(ids.account, ids.job), ids]));
      for (const notice of listed) {
        const [, account, job] =
          REPLACEMENT_TAG.exec(
            notice.tag.slice(
              0,
              notice.tag.endsWith(":temporary") ? -":temporary".length : undefined,
            ),
          ) ?? [];
        if (account !== undefined && job !== undefined)
          jobs.set(jobTag(account, job), { account, job });
      }
      await Promise.all([...jobs.values()].map((ids) => this.observeOverlap(ids, listed)));
    } catch (error) {
      this.options.report?.("notification.observe", error);
    }
  }

  private async within<T>(action: Promise<T>, ms: number): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null);
      }, ms);
    });
    try {
      return await Promise.race([action, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async jobNotices(
    tag: string,
    job: string,
    instance?: string,
    arbiter?: PushNotice,
  ): Promise<JobNoticeLookup> {
    const attempt = instance === undefined ? {} : { attempt: instance };
    const shown = await this.currentNotice((event) =>
      this.options.diagnostic?.(event, job, attempt),
    );
    if (shown === null) return { reason: "lookup-unavailable" };
    const journal = this.approvalWrites.get(tag);
    if (journal !== undefined && (await this.withNotificationStorage(() => journal)) === null)
      return { reason: "storage-unavailable" };
    const matching = shown.filter(
      (notice) => notice.tag === tag || notice.tag === temporaryTag(tag),
    );
    arbiter?.dispatch({
      type: "migration",
      wouldAddThird:
        matching.length >= 2 && matching.some((notice) => notice.tag === temporaryTag(tag)),
      inheritedExcess: matching.length >= 3,
    });
    const available = await this.withNotificationStorage(() =>
      this.options.notifier.observeJob(tag, matching),
    );
    this.options.diagnostic?.("notice-lookup-ok", job, { ...attempt, count: matching.length });
    if (available === null) return { reason: "storage-unavailable" };
    return available
      ? { notices: matching, common: shown.filter((notice) => notice.tag === UPDATE_TAG) }
      : { reason: "prior-pending" };
  }

  private async finalFits(
    ids: NoticeOwner,
    tag: string,
    { notices, common }: JobNoticeSnapshot,
    delivery?: Delivery,
  ): Promise<boolean> {
    const owned =
      common.length === 0
        ? []
        : await this.withNotificationStorage(() =>
            Promise.all(common.map((notice) => this.ownsCommon(ids, notice))),
          );
    if (owned === null) return false;
    const adding = notices.some((notice) => notice.tag === tag) ? 0 : 1;
    // Include the common slot that may settle or be issued in E1.
    const commonSlots = Math.max(
      owned.filter(Boolean).length,
      delivery?.arbiter.couldShowCommon === true ? 1 : 0,
    );
    return notices.length + adding + commonSlots <= 2;
  }

  private async ensureFinalSlot(
    ids: NoticeOwner,
    tag: string,
    lookup: JobNoticeSnapshot,
    lease: NoticeLease,
    delivery?: Delivery,
  ): Promise<JobNoticeSnapshot | null> {
    const legacy = temporaryTag(tag);
    if (!lookup.notices.some((notice) => notice.tag === legacy)) return lookup;
    if (await this.finalFits(ids, tag, lookup, delivery)) return lookup;

    let available = lookup;
    if (delivery === undefined && lookup.common.length > 0) {
      // A wake can reclaim an owned U. Count it until a fresh list confirms
      // the close, since the OS can keep the notice after close() returns.
      lease.check();
      await this.closeOwnedCommon(ids, lease.signal);
      lease.check();
      const refreshed = await this.jobNotices(tag, ids.job);
      if ("reason" in refreshed) return null;
      if (await this.finalFits(ids, tag, refreshed)) return refreshed;
      available = refreshed;
    }
    const retiring = available.notices.filter(
      (notice) => notice.tag === legacy && notificationStamp(notice) !== null,
    );
    if (retiring.length === 0) return null;
    lease.check();
    await Promise.all(retiring.map((notice) => this.options.notifier.retire(notice, lease)));
    lease.check();
    const remaining = await this.jobNotices(tag, ids.job, delivery?.instance, delivery?.arbiter);
    if ("reason" in remaining) return null;
    // retire() rechecks the individual before close. Require an independent
    // listing afterward so an OS that defers close leaves U as the fallback.
    const retired = new Set(retiring.map((notice) => notificationStamp(notice)?.instance));
    if (remaining.notices.some((notice) => retired.has(notificationStamp(notice)?.instance)))
      return null;
    return (await this.finalFits(ids, tag, remaining, delivery)) ? remaining : null;
  }

  /** Return whether another scoped notice fits, or null if verification or reservation fails. */
  // oxlint-disable-next-line eslint/max-lines-per-function -- related inspection, close and durable reservation must stay ordered
  private async clearForDisplay(
    shown: Displayed,
    tag: string,
    job: string,
    {
      instance,
      signal,
      keep,
      protectExisting,
      check,
    }: {
      instance?: string | undefined;
      signal?: AbortSignal;
      keep?: Displayed[number];
      protectExisting?: boolean;
      check?: () => void;
    } = {},
  ): Promise<boolean | null> {
    if (shown.length === 0) return true;
    const preserved =
      keep ??
      (shown.length < 2 ? undefined : this.preferredNotice(shown, protectExisting === true));
    const retiring = shown.filter((notice) => notice !== preserved);
    if (retiring.length === 0) return false;
    signal?.throwIfAborted();
    check?.();
    await Promise.all(
      retiring.map((notice) =>
        this.options.notifier.retire(notice, { signal, check }).catch(() => {}),
      ),
    );
    const lookup = await this.jobNotices(tag, job, instance);
    signal?.throwIfAborted();
    if ("reason" in lookup) return null;
    const remaining = lookup.notices;
    const known = new Set(shown.map((notice) => notificationStamp(notice)?.instance));
    if (remaining.some((notice) => !known.has(notificationStamp(notice)?.instance))) return false;
    const remainingCount = remaining.length - (preserved === undefined ? 0 : 1);
    if (remainingCount > 0)
      this.options.diagnostic?.("notice-close-pending", job, {
        ...(instance === undefined ? {} : { attempt: instance }),
        count: remainingCount,
      });
    // Leave room for a confirmed result if the OS is still showing an existing notice.
    if (protectExisting === true && preserved === undefined && remainingCount > 0) return false;
    if (remainingCount > 0) {
      const reserved = await this.reserveRetired(retiring);
      if (reserved === null) return null;
    }
    return remaining.length < 2 && (protectExisting !== true || remaining.length === 0);
  }

  private preferredNotice(
    shown: Displayed,
    protectApproval: boolean,
  ): Displayed[number] | undefined {
    const newest = shown.toSorted(
      (a, b) => (notificationStamp(b)?.shownAt ?? 0) - (notificationStamp(a)?.shownAt ?? 0),
    );
    return (
      (protectApproval
        ? newest.find((notice) => notificationStamp(notice)?.fence !== undefined)
        : undefined) ?? newest[0]
    );
  }

  private reserveRetired(retiring: Displayed) {
    return this.withNotificationStorage(() =>
      Promise.all(
        retiring.map(async (notice) => {
          const stamp = notificationStamp(notice);
          if (stamp !== null) await this.options.notifier.reserve(stamp.instance);
        }),
      ),
    );
  }

  private async recordReplacement(
    ids: { account: string; job: string },
    shown: Awaited<ReturnType<NotificationCleanup["current"]>>,
    instance: string,
    signal: AbortSignal,
  ): Promise<"unneeded" | "blocked" | "recorded"> {
    const previous = await this.notifications.replacementFor(ids, signal);
    const stamps = shown
      .map((notice) => notificationStamp(notice))
      .filter((stamp) => stamp !== null);
    const stamp =
      stamps.find((value) => value.fence !== undefined) ??
      stamps.find(
        (value) => value.instance === previous?.instance || value.instance === previous?.previous,
      );
    const observed =
      stamp?.fence === undefined ? undefined : { original: stamp.instance, fence: stamp.fence };
    const carried =
      stamp &&
      previous &&
      (stamp.instance === previous.instance || stamp.instance === previous.previous)
        ? { original: previous.original, fence: previous.fence, previous: stamp.instance }
        : undefined;
    const entry = observed ?? carried;
    if (entry === undefined) return "unneeded";
    if (this.options.origin === undefined) return "blocked";
    const journal = await this.notifications.observeReplacement(ids, this.options.origin, signal);
    if (journal === undefined) return "blocked";
    // Keep the active notice until the replacement is durably recorded.
    signal.throwIfAborted();
    const saved = await this.notifications.replace(
      ids,
      { ...entry, instance },
      signal,
      journal,
      this.options.now,
    );
    return saved ? "recorded" : "blocked";
  }

  private replacementFor(ids: { account: string; job: string }, signal?: AbortSignal) {
    return this.withNotificationStorage(
      (storageSignal) =>
        this.notifications.replacementFor(
          ids,
          signal === undefined ? storageSignal : either(signal, storageSignal),
        ),
      (event) => this.options.diagnostic?.(event, ids.job),
    );
  }

  private async replacementLive(ids: { account: string; job: string }, instance: string) {
    const entry = await this.replacementFor(ids);
    if (entry === null) return null;
    return entry?.instance === instance || entry?.previous === instance;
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

  private present(tag: string, action: (release: () => void) => Promise<void>): Promise<void> {
    // Serialize preparation for the existing workflow, then let another
    // preparation run while the OS owns the issued request.
    const earlier = this.presentations.get(tag) ?? Promise.resolve();
    const { promise: turn, resolve: release } = Promise.withResolvers<void>();
    this.presentations.set(tag, turn);
    return earlier
      .then(() => action(release))
      .finally(() => {
        release();
        if (this.presentations.get(tag) === turn) this.presentations.delete(tag);
      });
  }

  private async currentNotice(
    trace?: (event: "notice-lookup-timeout" | "notice-lookup-failed") => void,
    tag?: string,
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fallback = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        trace?.("notice-lookup-timeout");
        resolve(null);
      }, NOTIFICATION_LOOKUP_MS);
    });
    try {
      return await Promise.race([this.options.notifier.current(tag), fallback]);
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
      const shown = await this.currentNotice();
      if (shown === null) return;
      const retiring = new Set<Displayed[number]>();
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
              .map((notice) => {
                retiring.add(notice);
                return this.options.notifier.dismiss(notice, false);
              }),
          );
          await this.notifications.finishCleanup(intent);
        }),
      );
      await Promise.all(
        shown
          .filter((notice) => !retiring.has(notice))
          .map((notice) => this.cleanupReplacement(notice)),
      );
    } catch (error) {
      this.options.report?.("notification.cleanup", error);
    }
  }

  private async cleanupReplacement(notice: Displayed[number]): Promise<void> {
    const stamp = notificationStamp(notice);
    if (stamp?.approvalReplacement !== true) return;
    const [, account, job] = REPLACEMENT_TAG.exec(notice.tag) ?? [];
    if (account === undefined || job === undefined) return;
    // An unknown read leaves the generic available for approval restoration.
    if ((await this.replacementLive({ account, job }, stamp.instance)) !== false) return;
    // Re-list before closing: approval restoration can reuse this tag during the read.
    await this.options.notifier.reserve(stamp.instance);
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

  private async job(account: string, job: string, delivery?: Delivery): Promise<void> {
    try {
      const attempts = delivery === undefined ? 1 : PUSH_LOCK_RETRIES + 1;
      // oxlint-disable eslint/no-await-in-loop -- give a colliding push a short, bounded wait
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt !== 0)
          await new Promise<void>((resolve) => {
            setTimeout(resolve, PUSH_LOCK_DELAY_MS);
          });
        const acquired = await withJobWriter(this.options.locks, account, job, async (writer) => {
          if (writer === null) return false;
          await this.bounded(async (session, signal) => {
            if (session.account !== account) return;
            if (session.writer === undefined) {
              const ref = session.current;
              if (ref === undefined || !(await fenceJob(this.options.db, writer, ref, signal)))
                throw jobFenceRejected;
              session.writer = writer;
            }
            const outcome = await session.jobs.outcome(job);
            signal.throwIfAborted();
            await this.process(session, outcome, signal, delivery);
          }, writer);
          return true;
        });
        if (acquired) return;
      }
      // oxlint-enable eslint/no-await-in-loop
    } catch (error) {
      if (error === jobFenceRejected) this.options.diagnostic?.("job-fence-rejected", job);
      else {
        this.options.diagnostic?.("job-failed", job);
        this.options.report?.("approval.job", error);
      }
    }
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- one verified outcome governs the projection and claim
  private async process(
    session: SharedSession,
    outcome: JobOutcome,
    signal: AbortSignal,
    delivery?: Delivery,
  ): Promise<void> {
    const { account, device, jobs, log } = session;
    const job = outcome.job_id;
    const wait = outcome.approval;
    if (wait === undefined || !openOutcome(outcome)) {
      if (outcome.state === "open" && delivery !== undefined) {
        const result = await session.run(outcome);
        await this.after(session, outcome, result, signal, delivery);
      } else if (outcome.state !== "open") {
        await this.project(session, outcome, undefined, signal);
        if (delivery !== undefined) {
          delivery.fallback = "update";
          signal.throwIfAborted();
          delivery.arbiter.dispatch({ type: "common", reason: "intent" });
        }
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
    const row = await this.mailbox.readForJob({ account, device, job }, session.writer, signal);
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
      if (selected.kind === "waiting") await this.showApproval(session, outcome, signal, delivery);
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
      await this.after(session, outcome, result, signal, delivery);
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
    signal: AbortSignal,
    delivery?: Delivery,
  ): Promise<void> {
    if (result.kind === "released" || result.kind === "ignored") return;
    const outcome = await session.jobs.outcome(previous.job_id);
    const wait = outcome.approval;
    if (result.kind === "deferred" && wait !== undefined) {
      const snapshot = await current(session.log);
      const pending = this.pending(snapshot, outcome);
      if (pending === undefined) return;
      await this.project(session, outcome, undefined, signal, snapshot);
      await this.showApproval(session, outcome, signal, delivery);
    } else if (outcome.state !== "open") {
      await this.project(session, outcome, undefined, signal);
      if (
        delivery !== undefined &&
        result.kind === "completed" &&
        result.automatic === true &&
        outcome.state === "completed" &&
        outcome.response_event_id === result.eventId
      ) {
        await this.showAutomatic(session, previous.job_id, result, signal, delivery);
      }
    }
  }

  private async showAutomatic(
    { account, jobs }: SharedSession,
    job: string,
    result: Extract<PushResult, { eventId: string }>,
    signal: AbortSignal,
    delivery: Delivery,
  ): Promise<void> {
    const settings = await notificationSettings(this.options.db, signal);
    if (await delivery.confirming) return;
    if (!settings.automatic) {
      delivery.fallback = "update";
      delivery.arbiter.dispatch({ type: "common", reason: "intent" });
      return;
    }
    const tag = jobTag(account, job);
    const spec = jobNotice(account, job, jobs.api.now(), false);
    spec.options.body = sharedNoticeBody(settings.details, true, result.client, result.display);
    spec.options.renotify = false;
    spec.options.data = { url: "/", automatic: true };
    delivery.arbiter.candidate(
      "automatic",
      (lease) =>
        this.prepareInTurn(tag, lease, async (release) => {
          const lookup = await this.jobNotices(tag, job, delivery.instance, delivery.arbiter);
          lease.check();
          if ("reason" in lookup) return this.substitute(delivery, lookup.reason);
          if ((await this.ensureFinalSlot({ account, job }, tag, lookup, lease, delivery)) === null)
            return "unsafe";
          return this.prepareJob(
            spec,
            job,
            "automatic",
            crypto.randomUUID(),
            delivery,
            lease,
            release,
          );
        }),
      true,
    );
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
      session.writer,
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

  // oxlint-disable-next-line eslint/max-lines-per-function -- register approval with the current wake or push
  private async showApproval(
    session: SharedSession,
    outcome: JobOutcome,
    signal: AbortSignal,
    delivery?: Delivery,
  ): Promise<void> {
    const { account, device } = session;
    const job = outcome.job_id;
    const row = await this.mailbox.readForJob({ account, device, job }, session.writer, signal);
    if (row === undefined || row.phase !== "ready" || row.fence !== outcome.approval?.fence) return;
    const settings = await notificationSettings(this.options.db, signal);
    if (await (delivery?.confirming ?? this.confirming(account, job))) {
      if (delivery !== undefined) {
        delivery.verified = true;
        await this.foregroundNotice({ account, job }, delivery);
        if (row.deadline <= session.jobs.api.now())
          await this.project(session, outcome, undefined, signal);
      }
      return;
    }
    if (delivery !== undefined) delivery.verified = true;
    const tag = jobTag(account, job);
    const check = () => {
      signal.throwIfAborted();
    };
    if (delivery === undefined) {
      await this.present(tag, async (release) => {
        const prepared = await this.prepareApproval(
          session,
          outcome,
          row,
          settings.details,
          { signal, check },
          release,
        );
        if (typeof prepared !== "string") await prepared.show();
      });
      await this.observeOverlap({ account, job });
      return;
    }
    const finished = Promise.withResolvers<void>();
    delivery.arbiter.candidate(
      "approval",
      (lease) =>
        this.prepareInTurn(tag, lease, async (release) => {
          const prepared = await this.prepareApproval(
            session,
            outcome,
            row,
            settings.details,
            {
              signal: either(signal, lease.signal),
              check: () => {
                check();
                lease.check();
              },
            },
            release,
            delivery,
          );
          if (typeof prepared === "string") {
            finished.resolve();
            return prepared;
          }
          return {
            ...prepared,
            show: async (request) => {
              const shown = await prepared.show(request);
              if (shown) finished.resolve();
              return shown;
            },
          };
        }),
      row.approvalNotified === true,
    );
    // Keep the I3c journal under the job writer while its display settles.
    await this.within(finished.promise, Math.max(0, delivery.until - Date.now()));
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- require current outcome, row and listing before replacing an approval
  private async prepareApproval(
    session: SharedSession,
    outcome: JobOutcome,
    row: SharedApprovalRow,
    details: boolean,
    lease: NoticeLease,
    release: () => void,
    delivery?: Delivery,
  ): Promise<ApprovalPreparation | CommonReason> {
    const { account, jobs } = session;
    const { job, deadline, fence } = row;
    const ids = { account, job };
    const tag = jobTag(account, job);
    const { signal, check } = lease;
    check();
    const replaced = await this.replacementFor(ids, signal);
    const lookup = await this.jobNotices(tag, job, delivery?.instance, delivery?.arbiter);
    check();
    if (deadline <= jobs.api.now()) {
      await this.project(session, outcome, undefined, signal);
      if (delivery !== undefined) delivery.fallback = "update";
      return "intent";
    }
    if ("reason" in lookup || replaced === null)
      return delivery === undefined
        ? "unknown"
        : this.substitute(delivery, "reason" in lookup ? lookup.reason : "storage-unavailable");
    const shown = lookup.notices;
    const alreadyVisible = this.preferredNotice(
      shown.filter((notice) => notificationStamp(notice)?.fence === fence),
      true,
    );
    const existing = alreadyVisible === undefined ? null : notificationStamp(alreadyVisible);
    if (alreadyVisible !== undefined && existing !== null) {
      const verified = await this.clearForDisplay(shown, tag, job, {
        signal,
        check,
        keep: alreadyVisible,
      });
      check();
      if (replaced !== undefined)
        await this.notifications.forgetReplacement(ids, replaced.instance, signal);
      if (row.notificationInstance !== existing.instance)
        await this.mailbox.markApprovalNotified(row, signal, session.writer, existing.instance);
      if (delivery !== undefined) delivery.silent = verified !== null;
      return "intent";
    }
    const restored =
      replaced?.fence === fence &&
      (replaced.needsRestore === true ||
        shown.some((notice) => {
          const instance = notificationStamp(notice)?.instance;
          return instance === replaced.instance || instance === replaced.previous;
        }));
    const approvalAt = await this.notifications.approvalShownAt(
      ids,
      row.notificationInstance,
      signal,
    );
    check();
    const overwritten =
      approvalAt !== undefined &&
      shown.some((notice) => {
        const stamp = notificationStamp(notice);
        return stamp !== null && stamp.shownAt < approvalAt;
      });
    if (row.approvalNotified === true && !restored && !overwritten) {
      if (delivery !== undefined) delivery.silent = true;
      if (replaced !== undefined)
        await this.notifications.forgetReplacement(ids, replaced.instance, signal);
      return "intent";
    }
    if (overwritten) this.options.diagnostic?.("notice-overwritten", job);
    // C4 was checked by jobNotices. Let P1 replace a visible general T
    // so an explicit OS rejection leaves that notice visible.
    const remaining = await this.ensureFinalSlot(ids, tag, lookup, lease, delivery);
    if (remaining === null) return "unsafe";
    const general = remaining.notices.find((notice) => {
      const stamp = notificationStamp(notice);
      return (
        notice.tag === tag &&
        stamp !== null &&
        stamp.fence === undefined &&
        !stamp.automatic &&
        (stamp.temporary || stamp.approvalReplacement)
      );
    });
    if (remaining.notices.some((notice) => notice !== general)) {
      const cleared = await this.clearForDisplay(remaining.notices, tag, job, {
        signal,
        check,
        ...(general !== undefined && { keep: general }),
      });
      check();
      if (cleared !== true) return "unsafe";
    }
    if (delivery === undefined) await this.closeOwnedCommon(ids, signal);
    check();
    if (deadline <= jobs.api.now()) return "unsafe";
    const spec = jobNotice(account, job, deadline, true);
    spec.options.body = sharedNoticeBody(details, false, row.client, row.display);
    spec.options.renotify = false;
    spec.options.data = { url: confirmUrl(account, job, deadline), approvalFence: fence };
    return this.prepareJob(
      spec,
      job,
      "approval",
      crypto.randomUUID(),
      delivery,
      lease,
      release,
      undefined,
      async (instance, at) => {
        await this.notifications.recordApproval(ids, instance, at, signal);
        if (
          (await this.mailbox.markApprovalNotified(row, signal, session.writer, instance)) &&
          replaced !== undefined
        )
          await this.notifications.forgetReplacement(ids, replaced.instance, signal);
        notify(this.options, "approval_requested", job);
      },
    );
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- the durable admission mark follows the individual request
  private async prepareJob(
    spec: NoticeSpec,
    job: string,
    kind: "general" | "approval" | "automatic",
    instance: string,
    delivery: Delivery | undefined,
    { signal, check }: NoticeLease,
    release: () => void,
    undo?: () => Promise<void>,
    didShow?: (instance: string, at: number) => Promise<void>,
  ): Promise<ApprovalPreparation | CommonReason> {
    check();
    const tag = spec.options.tag ?? "";
    const replacement =
      isRecord(spec.options.data) && spec.options.data["approvalReplacement"] === true;
    const reservation = this.options.notifier.beginJobDisplay(tag, instance);
    const finish = (shown: boolean) =>
      this.withNotificationStorage(() =>
        this.options.notifier.finishJobDisplay(tag, instance, shown),
      );
    const reserved = await this.withNotificationStorage(() => reservation);
    if (reserved !== true || signal.aborted) {
      if (reserved !== false)
        void reservation.then((saved) => (saved ? finish(false) : null)).catch(() => {});
      return reserved === false ? "blocked" : "unsafe";
    }
    return {
      ...(delivery !== undefined &&
        kind === "general" &&
        !replacement && {
          reserve: (by, request) => this.reserveRequest(delivery, job, instance, by, request),
        }),
      cancel: async () => {
        try {
          await finish(false);
          await undo?.();
        } finally {
          release();
        }
      },
      show: async (request) => {
        const at = Date.now();
        const display = this.show(spec, job, kind, instance, {
          attempt: delivery?.instance ?? instance,
          request: request?.id,
          reason: replacement ? "replacement" : kind,
          temporary: kind === "general" && !replacement,
          reservedByCaller: delivery !== undefined,
          signal,
          beforeIssue: () => {
            if (delivery !== undefined && kind === "general" && Date.now() >= delivery.until)
              throw noticeDeadlinePassed;
          },
        });
        release();
        let shown = false;
        try {
          shown = await display;
          if (shown && didShow !== undefined) {
            const journal = didShow(instance, at);
            if (kind === "approval") this.approvalWrites.set(tag, journal);
            try {
              await journal;
            } finally {
              if (this.approvalWrites.get(tag) === journal) this.approvalWrites.delete(tag);
            }
          } else if (!shown) await undo?.();
        } catch (error) {
          this.options.report?.("notification.journal", error);
        } finally {
          await finish(shown);
        }
        return shown;
      },
    };
  }

  private async show(
    spec: ReturnType<typeof jobNotice>,
    job: string,
    kind: "general" | "temporary" | "approval" | "automatic",
    instance: string,
    details: NonNullable<Parameters<NotificationCleanup["show"]>[2]>,
  ): Promise<boolean> {
    const diagnostic = {
      attempt: details.attempt ?? instance,
      instance,
      ...(details.request === undefined ? {} : { request: details.request }),
      ...(details.reason === undefined ? {} : { reason: details.reason }),
    };
    this.options.diagnostic?.(`notice-${kind}`, job, diagnostic);
    try {
      await this.options.notifier.show(spec, instance, details);
      return true;
    } catch (error) {
      if (error === noticeDeadlinePassed) return false;
      this.options.diagnostic?.("notification-failed", job, diagnostic);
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
    writer?: JobWriter,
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
        writer,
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
