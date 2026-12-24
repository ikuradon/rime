// oxlint-disable import/max-dependencies, eslint/max-lines -- shared wakeups, projection and notifications share lock tenure
import type { JobOutcome, PushMessage } from "@rime/api-types";
import type { Jobs } from "../signer/jobs.ts";
import { isApiError } from "../signer/jobs.ts";
import { current, finalize } from "../signer/ledger.ts";
import { sharedChoice } from "../signer/shared-ledger.ts";
import { NoReply } from "../signer/request.ts";
import type { AskedRequest, PushResult, Signer } from "../signer/index.ts";
import type { PermissionLog } from "../sync/index.ts";
import type { Pairing, PermissionSnapshot } from "../sync/types.ts";
import { approvalKey } from "../sync/shared-state.ts";
import { openOutcome } from "../sync/reconcile.ts";
import { ApiFailure, isRecord, SyncRulesMismatch } from "../api/error.ts";
import { clientUrl } from "../ui/client-link.ts";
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
  JOB_NOTICES,
  jobNotice,
  jobTag,
  type KnownJob,
  NEW_VERSION_TAG,
  newVersionNotice,
  NOTICE_SHARED_JOB,
  NOTICE_WORKING,
  type NoticeSpec,
  UPDATE_TAG,
  updateNotice,
} from "./notice.ts";
import { pairingNoticeBody, sharedNoticeBody } from "./notice-body.ts";
import {
  notificationStamp,
  type NoticeReason,
  type NotificationCleanup,
} from "./notification-cleanup.ts";
import { NotificationMailbox, notificationSettings } from "./notification-mailbox.ts";
import { SharedMailbox, type SharedApprovalRow } from "./shared-mailbox.ts";
import { Tenure } from "./tenure.ts";
import { type Lane, Turns, USER } from "./turns.ts";
import { either } from "./transport.ts";
import type { DiagnosticFields, LocalEvent, WorkerEvent } from "./diagnostics.ts";

type JobPush = Extract<PushMessage, { type: "job" }>;
const NOTIFICATION_LOOKUP_MS = 250;
const NOTIFICATION_STORAGE_MS = 100;
/**
 * How long a push may wait for the request's result before it shows the neutral notice, from the start of the push
 * event. iOS never replaces a notice, so an earlier one stays beside the final one. A phone needs 2.2 to 4.4 s; WebKit
 * may stop a worker 10 s after the push started, and counts a push against the subscription after 30 s without a notice.
 */
const PUSH_NOTICE_BUDGET_MS = 5_000;
/** The notice's retries end here: the budget, the turn of the job's own notice and the common attempts. */
const PUSH_NOTICE_DEADLINE_MS = PUSH_NOTICE_BUDGET_MS + 1_000;
const FALLBACK_QUEUE_MS = 350;
const COMMON_ATTEMPT_MS = 200;
const COMMON_ATTEMPTS = 3;
/** Reading the mark, the display and writing the mark. The push shows its neutral notice after that. */
const NEW_VERSION_MS = 2 * NOTIFICATION_STORAGE_MS + COMMON_ATTEMPT_MS;
const commonDisplaySuperseded = new Error("common_display_superseded");
/** The work of one push on a request is cut off after this. */
const WORK_MS = 12_000;
/** After a run that used up its claims because of newer records of the log, one more follows after 1 to 1.5 s. */
const AGAIN_MS = 1_000;
const AGAIN_SPREAD_MS = 500;
/** It only starts with this much of the push's time left. A push on a phone needs 2.2 to 4.4 s. */
const RUN_ROOM_MS = 5_000;
const PUSH_LOCK_RETRIES = 3;
const PUSH_LOCK_DELAY_MS = 100;
/** How often a push reads whether the device that holds the request has finished it. */
const ELSEWHERE_MS = 1_000;
/**
 * B1: how long a job waits for its fence release (a readwrite of the main database, `job-writer.ts`) after its work
 * is done. The release has its own 2 s signal, but a release that is committing already does not end by it.
 */
const FENCE_RELEASE_WAIT_MS = 2_500;
const releasePending = Symbol("release-pending");
const REPLACEMENT_TAG = /^rime-job:([0-9a-f]{64}):([0-9a-f]{64})$/u;
const temporaryTag = (tag: string) => `${tag}:temporary`;
type Displayed = Awaited<ReturnType<NotificationCleanup["current"]>>;
type JobNoticeLookup =
  | { notices: Displayed }
  | { reason: "lookup-unavailable" | "storage-unavailable" | "prior-pending" };

/** Nothing is left to do for these, so their common notice is silent and leads to home. */
const settled: ReadonlySet<KnownJob> = new Set([
  "delivered",
  "automatic",
  "refused",
  "failed",
  "paired",
  "handled",
  "expired",
  "ended",
]);
/** Nothing is asked of the user, and iOS may keep the notice, so it makes no sound. It still leads to the request. */
const unasked: ReadonlySet<KnownJob> = new Set(["pressed", "postponed", "pressedPostponed"]);
const automaticStatus = { ok: "automatic", denied: "refused", error: "failed" } as const;

function endedAs({ state }: JobOutcome): KnownJob {
  if (state === "completed") return "handled";
  return state === "expired_with_response" ? "expired" : "ended";
}

/** A plain wait, for `ms` milliseconds. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

interface Delivery {
  instance: string;
  deadline: number;
  start: number;
  /** The same moment in elapsed time (`performance.now()`), for the work: the phone may correct its clock meanwhile. */
  arrived: number;
  keepAlive?: (cleanup: Promise<void>) => void;
  confirming: Promise<boolean>;
  until: number;
  common?: Promise<void>;
  /** What this push has verified about the request. Absent: unknown, and the notice says nothing about it. */
  known?: KnownJob;
  /** The signer decided to ask the user. The server's reply to that may still be missing. */
  asked?: AskedRequest;
  shown?: "general" | "quiet" | "final";
  /** The notice of this push was chosen before anything was known, so it does not say that the user is asked. */
  neutral?: boolean;
  /** The request waits for the user, but there was no room for its own notice, or the list could not be read. */
  withheld?: boolean;
  /** This push has the request in hand, or has read that another device has it. */
  working?: boolean;
  /** Another device still had the request when this push stopped looking. */
  elsewhere?: boolean;
  /** This push, or the one it takes over from, asked for the request and was not told that another device has it. */
  claimed?: boolean;
  /** The run of this push used up its claims because of newer records of the log. */
  overtaken?: boolean;
  /** The earlier push of the same request that still has it in hand. What it learns holds for this push too. */
  front?: Delivery;
}

function neutralText(working: boolean): string {
  return working ? NOTICE_WORKING : NOTICE_SHARED_JOB;
}

/** The notice of a push that shows none of the job's own. It says what this push has verified, and nothing more. */
function commonNotice(
  account: string,
  job: string,
  delivery: Delivery,
  silent: boolean,
  working: boolean,
): NoticeSpec {
  const { asked, deadline } = delivery;
  const known = delivery.known ?? (asked === undefined ? undefined : "approval");
  const spec = updateNotice();
  spec.options.body = known === undefined ? neutralText(working) : JOB_NOTICES[known];
  spec.options.renotify = false;
  if (known !== undefined && settled.has(known)) {
    delete spec.options.data;
    // The user has not heard of a new connection yet.
    if (known !== "paired") spec.options.silent = true;
  } else {
    spec.options.data = { url: confirmUrl(account, job, deadline) };
    spec.link = true;
    if (silent || (known !== undefined && unasked.has(known))) spec.options.silent = true;
  }
  return spec;
}

/**
 * The server refused the run because of a limit that time lifts: only then it names the time. If the user is being
 * asked, that notice says more.
 */
function learnRefusal(delivery: Delivery | undefined, error: unknown): void {
  if (delivery === undefined || delivery.asked !== undefined) return;
  if (!(error instanceof ApiFailure) || error.code !== "rate_limited") return;
  if (error.retry_after_ms === undefined) return;
  delivery.known = delivery.known === "pressed" ? "pressedPostponed" : "postponed";
}

/** The lane of a request that no app's lane is known for: the push of an older server, or work that nobody started. */
const NO_LANE = "";

/** May a request that waits for a device be claimed? `free`: only if no device holds it. */
type Start = boolean | "free";

/** Test builds only (R1d-2 body, `vite.config.ts`). Absent where it is not defined (other packages' tests). */
declare const RIME_PUSH_DELIVERY_DROP: boolean | undefined;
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
  /**
   * Test builds only (R1d-2 body): the signal a push's own job handling runs with, so that `changed` can tell a
   * delivery from inside a push apart from a page-started one. Read only when `RIME_PUSH_DELIVERY_DROP` is true:
   * other builds compile the call out (`check-ui-harness.mjs` checks that `pushSignal` is absent).
   */
  pushSignal?(signal: AbortSignal): AbortSignal;
  confirming?(account: string, job: string): Promise<boolean>;
  report?: WorkerDeps["report"];
  /** Value-free stage notifications for observability; never changes the flow. */
  stage?: StageNotifier;
  diagnostic?(
    event: LocalEvent | WorkerEvent,
    job: string,
    details?: Pick<DiagnosticFields, "fence" | "result"> & { attempt?: string; count?: number },
  ): void;
  /**
   * B1 (t442 option 2): keep work that a race stopped waiting for inside the current SW event (and the next one if
   * none is in flight), so no transaction it opens or queues is left behind when the event ends.
   */
  adopt?(pending: Promise<unknown>): void;
  /** B1: whether an event of this SW global is in flight. Without one, no new journal transaction starts. */
  live?(): boolean;
}

export class SharedWorker {
  private readonly mailbox: SharedMailbox;
  private readonly notifications: NotificationMailbox;
  private readonly notificationFailures = new Set<string>();
  private readonly presentations = new Map<string, Promise<void>>();
  private readonly turns = new Map<string, Turns>();
  /** Requests that the user opened or answered on this device: a later push for one of them does not wait in a lane. */
  private readonly started = new Set<string>();
  private readonly ticks = new Map<string, Promise<void>>();
  private readonly held = new Map<string, number>();
  /**
   * The push that has a request in hand, by the request's tag, until it has given the job's lock back. `done` settles
   * earlier: when it has learned what it can.
   */
  private readonly inHand = new Map<string, { delivery: Delivery; done: Promise<void> }>();
  /** When the storage and the server last answered for a request of this account. */
  private readonly answered = new Map<string, number>();

  constructor(private readonly options: SharedWorkerOptions) {
    this.mailbox = new SharedMailbox(options.db);
    this.notifications = new NotificationMailbox(options.db);
  }

  async push(
    { account_id: account, job_id: job, deadline, lane = NO_LANE }: JobPush,
    keepAlive?: (cleanup: Promise<void>) => void,
    instance: string = crypto.randomUUID(),
  ): Promise<void> {
    const tag = jobTag(account, job);
    const start = Date.now();
    const delivery: Delivery = {
      instance,
      deadline,
      start,
      arrived: performance.now(),
      confirming: this.confirming(account, job),
      until: start + PUSH_NOTICE_DEADLINE_MS,
      ...(keepAlive !== undefined && { keepAlive }),
    };
    this.options.diagnostic?.("push-received", job, { attempt: instance });
    let fallback: Promise<void> | undefined;
    const ensureNotice = () => (fallback ??= this.ensureDelivery(tag, account, job, delivery));
    const timer = setTimeout(() => {
      void ensureNotice().catch(() => {});
    }, PUSH_NOTICE_BUDGET_MS);
    try {
      await this.options.syncClock();
      await this.job(account, job, lane, true, delivery);
    } catch (error) {
      this.options.report?.("approval.push", error);
    } finally {
      clearTimeout(timer);
      await ensureNotice();
      // The neutral notice came first, and the server's reply that shows the approval never arrived.
      if (delivery.neutral === true && delivery.asked !== undefined && delivery.known === undefined)
        await this.showLate(tag, account, job, delivery.asked, delivery);
      if (delivery.neutral === true && delivery.withheld === true)
        await this.showWithheld(account, job, delivery);
      if (delivery.shown === undefined)
        this.options.diagnostic?.("notice-push-unshown", job, { attempt: delivery.instance });
    }
  }

  private async ensureDelivery(
    tag: string,
    account: string,
    job: string,
    delivery: Delivery,
  ): Promise<void> {
    if (delivery.shown !== undefined) return;
    if (this.learnFromFront(delivery)) return this.showCommon(account, job, delivery);
    // The approval's own notice may be on its way in this queue. Anything else that is known needs no job notice.
    if (delivery.known !== undefined && delivery.known !== "approval")
      return this.showCommon(account, job, delivery);
    const queued = this.present(tag, async (release) => {
      if (delivery.shown !== undefined || Date.now() >= delivery.until) return;
      if (delivery.asked !== undefined)
        await this.showAsked(account, job, delivery.asked, delivery, release);
      else if (delivery.known === undefined)
        await this.showDelivery(account, job, delivery, release);
    }).catch(() => {});
    await this.within(queued, FALLBACK_QUEUE_MS);
    if (delivery.shown === undefined) await this.showCommon(account, job, delivery);
  }

  private async showLate(
    tag: string,
    account: string,
    job: string,
    asked: AskedRequest,
    delivery: Delivery,
  ): Promise<void> {
    await this.present(tag, (release) =>
      this.showAsked(account, job, asked, delivery, release, true),
    ).catch(() => {});
  }

  /** The neutral notice of this push asks for nothing, so the common one follows it and says that the user is needed. */
  private async showWithheld(account: string, job: string, delivery: Delivery): Promise<void> {
    const { shown } = delivery;
    delivery.known ??= "approval";
    if (delivery.known !== "approval") return;
    delete delivery.common;
    delete delivery.shown;
    delivery.until = Date.now() + COMMON_ATTEMPTS * COMMON_ATTEMPT_MS;
    await this.showCommon(account, job, delivery);
    // The push has had its notice, whatever became of this one.
    if (shown !== undefined) delivery.shown ??= shown;
  }

  /** The approval notice from memory, while the server's reply or the stored form is still missing. */
  private async showAsked(
    account: string,
    job: string,
    { fence, client, display }: AskedRequest,
    delivery: Delivery,
    release: () => void,
    late = false,
  ): Promise<void> {
    const tag = jobTag(account, job);
    const instance = delivery.instance;
    if (!(await delivery.confirming)) {
      const lookup = await this.jobNotices(tag, job, instance);
      const free =
        "notices" in lookup && (await this.clearForDisplay(lookup.notices, tag, job, { instance }));
      const settings = await this.withNotificationStorage((signal) =>
        notificationSettings(this.options.db, signal),
      );
      if (late ? delivery.shown === "final" : delivery.shown !== undefined) return;
      const { deadline } = delivery;
      const form = { account, job, deadline, fence, client, display };
      if (
        free === true &&
        (await this.showVerifiedApproval(
          form,
          settings?.details === true,
          release,
          undefined,
          delivery,
        )) !== undefined
      )
        return;
      delivery.withheld = true;
    }
    await this.showCommon(account, job, delivery);
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- keep the durable journal and OS replacement ordered
  private async showDelivery(
    account: string,
    job: string,
    delivery: Delivery,
    release: () => void,
  ): Promise<void> {
    const instance = crypto.randomUUID();
    delivery.neutral = true;
    const { deadline, keepAlive } = delivery;
    const tag = jobTag(account, job);
    const spec = jobNotice(account, job, deadline, false);
    spec.options.body = neutralText(this.isWorking(account, delivery));
    spec.options.renotify = false;
    spec.link = true;
    const attempt = { attempt: delivery.instance };
    const lookup = await this.jobNotices(tag, job, delivery.instance);
    if (delivery.shown !== undefined || Date.now() >= delivery.until) return;
    if ("reason" in lookup) return this.showCommon(account, job, delivery, false, lookup.reason);
    const initial = lookup.notices;
    const ids = { account, job };
    if (await delivery.confirming) {
      const replaced = await this.replacementFor(ids);
      return this.showCommon(account, job, delivery, replaced !== null);
    }
    if (initial.some((notice) => notificationStamp(notice)?.automatic === true))
      return this.showCommon(account, job, delivery);
    let replaced =
      initial.length === 1
        ? await this.withNotificationStorage(
            (signal) => this.recordReplacement(ids, initial, instance, signal),
            (event) => this.options.diagnostic?.(event, job, attempt),
          )
        : "unneeded";
    if (delivery.shown !== undefined || Date.now() >= delivery.until) return;
    let shown = initial;
    if (replaced === "recorded") {
      const [observed] = initial;
      const target = observed === undefined ? null : notificationStamp(observed);
      const recheck = await this.jobNotices(tag, job, delivery.instance);
      if ("reason" in recheck)
        return this.showCommon(account, job, delivery, false, recheck.reason);
      const verified = recheck.notices;
      if (
        target === null ||
        !verified.some((notice) => notificationStamp(notice)?.instance === target.instance)
      ) {
        const forgotten = await this.withNotificationStorage((signal) =>
          this.notifications.forgetReplacement(ids, instance, signal),
        );
        if (forgotten === null || verified.length > 0)
          return this.showCommon(account, job, delivery);
        replaced = "unneeded";
      } else if (verified.length > 1) {
        return this.showCommon(account, job, delivery);
      }
      shown = verified;
    }
    if (delivery.shown !== undefined || Date.now() >= delivery.until) return;
    if (replaced === null || replaced === "blocked") return this.showCommon(account, job, delivery);
    const cleared = await this.clearForDisplay(shown, tag, job, {
      instance: delivery.instance,
      protectExisting: true,
    });
    if (cleared !== true)
      return this.showCommon(
        account,
        job,
        delivery,
        false,
        cleared === null ? "lookup-unavailable" : "no-slot",
      );
    if (delivery.shown !== undefined) return;
    if (replaced === "recorded") {
      // A later SW can check this exact display even if the immediate journal read fails.
      spec.options.data = { url: confirmUrl(account, job, deadline), approvalReplacement: true };
    }
    const cleanup = (displayed: boolean) => {
      if (!displayed) return;
      const reserve = () => this.options.notifier.reserve(instance).catch(() => {});
      const pending =
        replaced === "recorded"
          ? this.replacementLive(ids, instance).then((live) =>
              live === false ? reserve() : undefined,
            )
          : reserve();
      try {
        keepAlive?.(pending);
      } catch {
        // The platform can settle after the push event has ended.
      }
    };
    if (
      !(await this.showJob(
        spec,
        tag,
        job,
        "general",
        instance,
        release,
        undefined,
        delivery,
        cleanup,
      ))
    )
      await this.showCommon(account, job, delivery);
  }

  private async confirming(account: string, job: string): Promise<boolean> {
    try {
      return (await this.options.confirming?.(account, job)) === true;
    } catch {
      return false;
    }
  }

  private showCommon(
    account: string,
    job: string,
    delivery: Delivery,
    silent = false,
    reason: NoticeReason = "common",
  ): Promise<void> {
    return (delivery.common ??= this.retryCommon(account, job, delivery, silent, reason));
  }

  private async retryCommon(
    account: string,
    job: string,
    delivery: Delivery,
    silent: boolean,
    reason: NoticeReason,
  ): Promise<void> {
    const spec = commonNotice(
      account,
      job,
      delivery,
      // The push that has the request in hand has shown the approval itself.
      silent || (delivery.known === "approval" && delivery.front?.shown === "final"),
      this.isWorking(account, delivery),
    );
    const neutral = delivery.asked === undefined && delivery.known === undefined;
    if (neutral) delivery.neutral = true;
    // oxlint-disable-next-line eslint/no-await-in-loop -- each retry gets its own bounded OS attempt
    for (let i = 0; i < COMMON_ATTEMPTS && delivery.shown === undefined; i++) {
      // iOS may stop the worker past the deadline. A push without any notice counts against the subscription, so the
      // first attempt is always made.
      const remaining = i === 0 ? COMMON_ATTEMPT_MS : delivery.until - Date.now();
      if (remaining <= 0) return;
      const instance = crypto.randomUUID();
      const display = this.show(spec, job, "temporary", instance, {
        attempt: delivery.instance,
        reason,
        temporary: true,
        beforeIssue: () => {
          if (delivery.shown !== undefined || (i > 0 && Date.now() >= delivery.until))
            throw commonDisplaySuperseded;
          // Only now: if the push has its notice already, this one is not shown and that one stays the last word.
          delivery.neutral = neutral;
        },
      }).then((shown) => {
        if (shown) {
          delivery.shown ??= "quiet";
          this.cleanupCommon(instance, delivery);
        }
        return shown;
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- wait for success or this attempt's deadline
      if ((await this.within(display, Math.min(COMMON_ATTEMPT_MS, remaining))) === null)
        this.options.diagnostic?.("notice-display-timeout", job, { attempt: instance });
    }
  }

  private cleanupCommon(instance: string, { keepAlive }: Delivery): void {
    const cleanup = (async () => {
      await this.within(this.reserveCommon(instance), FALLBACK_QUEUE_MS);
    })();
    try {
      keepAlive?.(cleanup);
    } catch {
      // An OS result can arrive after the push event has ended.
    }
  }

  private async reserveCommon(instance: string): Promise<void> {
    try {
      await this.options.notifier.reserve(instance);
      const shown = await this.currentNotice();
      if (shown === null) return;
      await this.reserveRetired(shown.filter((notice) => notice.tag === UPDATE_TAG));
    } catch {
      // A later wake can collect any previous reservations.
    }
  }

  /** Stop waiting for `action` after `ms`. The event keeps it (`adopt`): it may still use storage. */
  private async within<T>(action: Promise<T>, ms: number): Promise<T | null> {
    this.options.adopt?.(action);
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

  private async jobNotices(tag: string, job: string, instance?: string): Promise<JobNoticeLookup> {
    const attempt = instance === undefined ? {} : { attempt: instance };
    const shown = await this.currentNotice((event) =>
      this.options.diagnostic?.(event, job, attempt),
    );
    if (shown === null) return { reason: "lookup-unavailable" };
    const matching = shown.filter(
      (notice) => notice.tag === tag || notice.tag === temporaryTag(tag),
    );
    const available = await this.withNotificationCache(() =>
      this.options.notifier.observeJob(tag, matching),
    );
    this.options.diagnostic?.("notice-lookup-ok", job, { ...attempt, count: matching.length });
    if (available === null) return { reason: "storage-unavailable" };
    return available ? { notices: matching } : { reason: "prior-pending" };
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
    }: {
      instance?: string | undefined;
      signal?: AbortSignal;
      keep?: Displayed[number];
      protectExisting?: boolean;
    } = {},
  ): Promise<boolean | null> {
    if (shown.length === 0) return true;
    const preserved =
      keep ??
      (shown.length < 2 ? undefined : this.preferredNotice(shown, protectExisting === true));
    const retiring = shown.filter((notice) => notice !== preserved);
    if (retiring.length === 0) return false;
    signal?.throwIfAborted();
    await Promise.all(
      retiring.map((notice) => this.options.notifier.retire(notice, { signal }).catch(() => {})),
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
    return this.withNotificationCache(() =>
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

  /**
   * A notification journal call (IndexedDB), waited for at most `NOTIFICATION_STORAGE_MS` (then `null`, as
   * unavailable). Its transaction is asked to abort, and the event keeps the call (`adopt`): in WebKit a queued
   * transaction does not abort until it runs. With no event in flight, nothing starts (the next scan recovers the
   * journal).
   */
  private withNotificationStorage<T>(
    action: (signal: AbortSignal) => Promise<T>,
    trace?: (event: "notice-storage-timeout" | "notice-storage-failed") => void,
  ): Promise<T | null> {
    if (this.options.live?.() === false) return Promise.resolve(null);
    return this.withNotificationCache(action, trace);
  }

  /**
   * The display bookkeeping in Cache Storage (`observeJob`, `reserve`, `beginJobDisplay`, `finishJobDisplay`), with
   * the same bound and adoption. Not IndexedDB, so it runs also when no event is in flight: a display that settles
   * after its event must still finish its reservation.
   */
  private async withNotificationCache<T>(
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
      const call = action(controller.signal);
      this.options.adopt?.(call);
      return await Promise.race([call, timeout]);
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

  private turnsOf(account: string): Turns {
    const turns = this.turns.get(account) ?? new Turns();
    this.turns.set(account, turns);
    return turns;
  }

  private async currentNotice(
    trace?: (event: "notice-lookup-timeout" | "notice-lookup-failed") => void,
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fallback = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        trace?.("notice-lookup-timeout");
        resolve(null);
      }, NOTIFICATION_LOOKUP_MS);
    });
    try {
      return await Promise.race([this.options.notifier.current(), fallback]);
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

  /**
   * The user opened or answered this request. A request that still waits for a device starts here as it would by a
   * push, so that the page does not wait for the server's next one.
   */
  async resume(account: string, job: string): Promise<void> {
    this.options.diagnostic?.("resume", job);
    this.started.add(jobTag(account, job));
    // A push may hold the request's lock while it waits in a lane. Then that push carries out what the user pressed.
    this.turnsOf(account).hurry(job);
    await this.options.syncClock();
    await this.job(account, job, USER, true);
  }

  /**
   * The clean-up closed an old notice of this request (`slotAvailable`), so there is room for a newer one. It runs with
   * every push and nobody pressed anything: the request takes its turn like one of an app.
   */
  async noticeClosed(tag: string): Promise<void> {
    const [, account, job] = tag.split(":");
    if (account === undefined || job === undefined) return;
    this.options.diagnostic?.("resume", job);
    await this.options.syncClock();
    await this.job(account, job, NO_LANE, true);
  }

  private async scan(account: string): Promise<void> {
    await this.options.syncClock();
    const jobs = await this.bounded(async (session, signal) => {
      if (session.account !== account) return [];
      const snapshot = await current(session.log);
      const local = await this.mailbox.list(account, session.device, signal);
      const shown = await this.currentNotice();
      const finished = await this.finished(session, shown);
      const pending = [...(snapshot.shared?.pendingApprovals.values() ?? [])]
        .filter(
          ({ record }) =>
            record.validUntilMax >= session.jobs.api.now() &&
            snapshot.shared?.history.has(record.jobId) !== true &&
            // A decision in the log still has to be settled (`finalize`).
            (!finished.has(record.jobId) || snapshot.pending.has(record.jobId)),
        )
        .map(({ record }) => record.jobId);
      // An approval shown from memory has no stored form, so only its notice leads back to the request.
      const asked = (shown ?? []).flatMap((notice) => {
        const [, owner, job] = REPLACEMENT_TAG.exec(notice.tag) ?? [];
        const fence = notificationStamp(notice)?.fence;
        return job !== undefined && owner === account && fence !== undefined ? [job] : [];
      });
      return [...new Set([...local.map(({ job }) => job), ...pending, ...asked])];
    });
    /* oxlint-disable eslint/no-await-in-loop -- each job has its own lock and bounded tenure */
    for (const job of jobs ?? []) await this.job(account, job, USER, false);
    /* oxlint-enable eslint/no-await-in-loop */
  }

  /**
   * Requests that need no more look, although the log lists them until its next checkpoint: the server told this
   * registration that they have ended, and none of their notices stands. Without the list of notices, none.
   */
  private async finished(
    { account, current: ref }: SharedSession,
    shown: Displayed | null,
  ): Promise<Set<string>> {
    if (shown === null || ref === undefined) return new Set();
    const jobs = await this.withNotificationStorage(() => this.notifications.finished(ref));
    const standing = new Set(
      shown.filter((notice) => notificationStamp(notice)?.automatic !== true).map(({ tag }) => tag),
    );
    const quiet = (jobs ?? []).filter((job) => {
      const tag = jobTag(account, job);
      return !standing.has(tag) && !standing.has(temporaryTag(tag));
    });
    return new Set(quiet);
  }

  private async job(
    account: string,
    job: string,
    lane: Lane,
    start: Start,
    delivery?: Delivery,
  ): Promise<void> {
    try {
      if (await this.tryLock(account, job, lane, start, delivery)) return;
      // B1 (t442 option 6): another SW global holds this job's lock (it may be frozen inside the job).
      this.options.diagnostic?.(
        "job-lock-busy",
        job,
        delivery === undefined ? {} : { attempt: delivery.instance },
      );
      if (delivery === undefined) return;
      // If the earlier push claimed the request, this one only reads. A third push may be faster: then wait for that.
      // oxlint-disable-next-line eslint/no-await-in-loop -- one earlier push after the other, inside this push's 5 s
      while (await this.waitForFront(account, job, delivery)) {
        const next = delivery.claimed === true ? false : "free";
        // oxlint-disable-next-line eslint/no-await-in-loop -- as above
        if (await this.tryLock(account, job, lane, next, delivery)) return;
      }
    } catch (error) {
      // Another device has the request (`conflict`): the storage and the server did answer.
      if (!isApiError(error, "conflict")) this.answered.delete(account);
      if (error === jobFenceRejected) this.options.diagnostic?.("job-fence-rejected", job);
      else {
        const mismatch = error instanceof SyncRulesMismatch;
        this.options.diagnostic?.(mismatch ? "rules-mismatch" : "job-failed", job);
        this.options.report?.("approval.job", error);
        if (mismatch) await this.showNewVersion(account, job, delivery);
      }
    }
  }

  /** `tryJob`, with a short, bounded wait for a colliding push. */
  private async tryLock(
    account: string,
    job: string,
    lane: Lane,
    start: Start,
    delivery: Delivery | undefined,
  ): Promise<boolean> {
    const attempts = delivery === undefined ? 1 : PUSH_LOCK_RETRIES + 1;
    /* oxlint-disable eslint/no-await-in-loop -- one attempt after the other */
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt !== 0) await pause(PUSH_LOCK_DELAY_MS);
      if (await this.tryJob(account, job, lane, start, delivery)) {
        if (delivery?.overtaken === true) await this.runAgain(account, job, lane, delivery);
        return true;
      }
    }
    /* oxlint-enable eslint/no-await-in-loop */
    return false;
  }

  /**
   * The server sends its next push only 15 s after the last one. So once the other device had time to finish, this push
   * takes the request up again as that next push would: with its own turn, lock and session, a new read of the log and a
   * new judgement. Nothing of the first run is left. It happens once, and only for a request that nobody has (`process`).
   */
  private async runAgain(
    account: string,
    job: string,
    lane: Lane,
    delivery: Delivery,
  ): Promise<void> {
    const wait = AGAIN_MS + Math.random() * AGAIN_SPREAD_MS;
    if (this.workLeft(delivery) - wait < RUN_ROOM_MS) return;
    await pause(wait);
    delete delivery.asked;
    delete delivery.known;
    await this.tryJob(account, job, lane, true, delivery);
  }

  /** A push has 12 s for its work. The second run gets what the first one and the wait have left. */
  private workLeft(delivery: Delivery | undefined): number {
    return delivery?.overtaken === true ? delivery.arrived + WORK_MS - performance.now() : WORK_MS;
  }

  /**
   * Call this only where the request takes its place, without an await between: the user may press while the push asks
   * for the lock. A press after that finds the request in its lane (`hurry`).
   */
  private laneOf(tag: string, lane: Lane): Lane {
    return this.started.has(tag) ? USER : lane;
  }

  /** `false` if another holder has the job's lock. */
  private async tryJob(
    account: string,
    job: string,
    lane: Lane,
    start: Start,
    delivery: Delivery | undefined,
  ): Promise<boolean> {
    const tag = jobTag(account, job);
    try {
      return await this.withJob(account, job, (writer) =>
        this.holding(tag, delivery, (watched) =>
          this.turnsOf(account).run(job, this.laneOf(tag, lane), async (pass) => {
            const left = this.workLeft(delivery);
            if (left < RUN_ROOM_MS) return;
            await this.bounded(
              async (session, signal) => {
                if (session.account !== account) return;
                if (session.writer === undefined) {
                  const ref = session.current;
                  if (ref === undefined || !(await fenceJob(this.options.db, writer, ref, signal)))
                    throw jobFenceRejected;
                  session.writer = writer;
                }
                const outcome = await session.jobs.outcome(job);
                signal.throwIfAborted();
                this.answered.set(account, Date.now());
                // Test builds only: the condition folds to false in every other build, which drops the hook's call.
                const scoped =
                  // `typeof … === "boolean"`: safe where the constant is not defined (other packages' tests).
                  typeof RIME_PUSH_DELIVERY_DROP === "boolean" &&
                  RIME_PUSH_DELIVERY_DROP &&
                  delivery !== undefined
                    ? (this.options.pushSignal?.(signal) ?? signal)
                    : signal;
                await this.process(session, outcome, scoped, delivery, start, pass);
                if (watched && delivery !== undefined)
                  await this.watchOn(session, outcome, delivery, pass);
              },
              writer,
              left,
            );
          }),
        ),
      );
    } finally {
      // Not before the lock is free: until then, a later push that finds it busy knows whom to wait for.
      if (delivery !== undefined && this.inHand.get(tag)?.delivery === delivery)
        this.inHand.delete(tag);
    }
  }

  /**
   * While `work` runs, later pushes of the same request find this one and wait for what it learns. `watched`: this
   * push takes over from one that was looking for the end of another device's work.
   */
  private async holding<T>(
    tag: string,
    delivery: Delivery | undefined,
    work: (watched: boolean) => Promise<T>,
  ): Promise<T> {
    if (delivery === undefined) return work(false);
    const { promise: done, resolve } = Promise.withResolvers<void>();
    this.inHand.set(tag, { delivery, done });
    const watched = delivery.front?.elsewhere === true;
    delete delivery.front;
    delivery.working = true;
    try {
      return await work(watched);
    } finally {
      delivery.working = delivery.elsewhere === true;
      resolve();
    }
  }

  /**
   * An earlier push has this request in hand: wait for its result while this push may still wait with its notice.
   * `true`: it let go, and this push has to read the request itself. Either the earlier one learned nothing (the
   * request can have moved on since its last read, and the server may have sent this push to say so), or it only learned
   * that the server refused it for now, or the request waits for the user and the earlier push has not shown its
   * approval notice.
   */
  private async waitForFront(account: string, job: string, delivery: Delivery): Promise<boolean> {
    const entry = this.inHand.get(jobTag(account, job));
    if (entry === undefined) return false;
    const front = entry.delivery;
    delivery.front = front;
    await Promise.race([entry.done, pause(this.budgetLeft(delivery))]);
    if (delivery.shown !== undefined || this.budgetLeft(delivery) === 0) return false;
    if (front.claimed === true) delivery.claimed = true;
    if ((front.known === "approval" && front.shown !== "final") || front.known === "postponed") {
      delivery.known = front.known;
      return true;
    }
    if (!this.learnFromFront(delivery)) return true;
    await this.showCommon(account, job, delivery);
    return false;
  }

  /** `true`: the push that has the request in hand knows what this one can say. */
  private learnFromFront(delivery: Delivery): boolean {
    const { front } = delivery;
    const known = front?.known ?? (front?.asked === undefined ? undefined : "approval");
    if (known === undefined) return false;
    delivery.known = known;
    return true;
  }

  private budgetLeft({ start }: Delivery): number {
    return Math.max(0, start + PUSH_NOTICE_BUDGET_MS - Date.now());
  }

  /** Whether the request is in work, or in line behind one that is: storage and server have answered meanwhile. */
  private isWorking(account: string, delivery: Delivery): boolean {
    const { working, start } = delivery.front ?? delivery;
    return working === true && (this.answered.get(account) ?? -1) >= start;
  }

  /** The earlier push stopped looking because its own time was over: go on, if the other device still has the request. */
  private async watchOn(
    session: SharedSession,
    { job_id: job, state, approval, lease_expires_at: lease }: JobOutcome,
    delivery: Delivery,
    pass: () => void,
  ): Promise<void> {
    if (state !== "open" || approval !== undefined || lease === undefined) return;
    pass();
    await this.watchElsewhere(session, job, delivery);
  }

  /**
   * Another device has this request, and the server sends no push when that one finishes it. So this push looks for the
   * end while it may still wait with its notice. It only reads.
   */
  private async watchElsewhere(
    { jobs }: SharedSession,
    job: string,
    delivery: Delivery,
  ): Promise<void> {
    /* oxlint-disable eslint/no-await-in-loop -- one read at a time, until the notice is due */
    for (;;) {
      await pause(Math.min(ELSEWHERE_MS, this.budgetLeft(delivery)));
      if (delivery.shown !== undefined || this.budgetLeft(delivery) === 0) break;
      const outcome = await Promise.race([
        jobs.outcome(job).catch(() => null),
        pause(this.budgetLeft(delivery)).then(() => null),
      ]);
      if (outcome === null) {
        // Too late, or unknown: then the notice says nothing about the request.
        if (this.budgetLeft(delivery) === 0) break;
        return;
      }
      if (outcome.state === "awaiting_approval") {
        delivery.known = "approval";
        return;
      }
      if (outcome.state !== "open") {
        delivery.known = endedAs(outcome);
        return;
      }
      if (outcome.lease_expires_at === undefined) return;
    }
    /* oxlint-enable eslint/no-await-in-loop */
    delivery.elsewhere = true;
  }

  /**
   * Run `work` with the job's Writer: `false` if another holder has the lock. Once `work` is done, the lock's own
   * fence release (a readwrite of the main database) is waited for at most `FENCE_RELEASE_WAIT_MS`; after that the
   * event keeps it (`adopt`) and the job goes on. A failure of `work` is still thrown.
   */
  private async withJob(
    account: string,
    job: string,
    work: (writer: JobWriter) => Promise<void>,
  ): Promise<boolean> {
    const done = Promise.withResolvers<void>();
    let failure: { error: unknown } | undefined;
    const held = withJobWriter(this.options.locks, account, job, async (writer) => {
      if (writer === null) return false;
      try {
        await work(writer);
      } catch (error) {
        failure = { error };
        throw error;
      } finally {
        done.resolve();
      }
      return true;
    });
    this.options.adopt?.(held);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const released = done.promise.then(
      () =>
        new Promise<typeof releasePending>((resolve) => {
          timer = setTimeout(() => {
            resolve(releasePending);
          }, FENCE_RELEASE_WAIT_MS);
        }),
    );
    try {
      const result = await Promise.race([held, released]);
      if (result !== releasePending) return result;
    } finally {
      clearTimeout(timer);
    }
    this.options.diagnostic?.("job-release-pending", job);
    if (failure !== undefined) throw failure.error;
    return true;
  }

  /**
   * The server follows newer rules, so this version can sign nothing until the user opens Rime (t533). That is said
   * once: every later push of this version shows the neutral notice, without a sound, which the next one replaces.
   */
  private async showNewVersion(account: string, job: string, delivery?: Delivery): Promise<void> {
    const { notifier } = this.options;
    const told = this.present(NEW_VERSION_TAG, async () => {
      // An unreadable mark means that the text is shown again, never that it is left out.
      if ((await this.withNotificationCache(() => notifier.toldNewVersion())) === true) return;
      const shown = await this.show(newVersionNotice(), job, "general", crypto.randomUUID(), {
        ...(delivery === undefined ? {} : { attempt: delivery.instance }),
        reason: "new-version",
      });
      if (!shown) return;
      if (delivery !== undefined) delivery.shown ??= "quiet";
      await this.withNotificationCache(() => notifier.markNewVersionTold());
    });
    await this.within(told, NEW_VERSION_MS);
    if (delivery !== undefined && delivery.shown === undefined)
      await this.showCommon(account, job, delivery, true);
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- one verified outcome governs the projection and claim
  private async process(
    session: SharedSession,
    outcome: JobOutcome,
    signal: AbortSignal,
    delivery: Delivery | undefined,
    start: Start,
    pass: () => void,
  ): Promise<void> {
    const { account, device, jobs, log } = session;
    const job = outcome.job_id;
    const wait = outcome.approval;
    const held = outcome.lease_expires_at !== undefined;
    const free = outcome.state === "open" && wait === undefined && !held;
    // Before the second run: a wait or a lease ends the pass. A request that has ended is told below.
    if (delivery?.overtaken === true && openOutcome(outcome) && !free) return;
    if (wait === undefined || !openOutcome(outcome)) {
      if (outcome.state === "open" && (start === "free" ? free : start)) {
        if (delivery !== undefined) delivery.claimed = true;
        const result = await session
          .run(outcome, (asked) => {
            if (delivery === undefined) return;
            if (asked === undefined) delete delivery.asked;
            else delivery.asked = asked;
          })
          .catch(async (error: unknown) => {
            learnRefusal(delivery, error);
            if (delivery !== undefined && isApiError(error, "conflict")) {
              delete delivery.claimed;
              pass();
              await this.watchElsewhere(session, job, delivery);
            }
            throw error;
          });
        pass();
        await this.after(session, outcome, result, signal, delivery);
        if (result.kind === "released" && result.overtaken === true && delivery !== undefined)
          delivery.overtaken = true;
      } else if (outcome.state !== "open") {
        if (delivery !== undefined) delivery.known = endedAs(outcome);
        await this.project(session, outcome, undefined, signal);
        if (delivery !== undefined) {
          const pairing =
            outcome.state === "completed" ? await this.pairedElsewhere(session, job) : undefined;
          signal.throwIfAborted();
          if (pairing === undefined) await this.showCommon(account, job, delivery);
          else await this.showResult(session, job, pairing, signal, delivery);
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
      if (delivery !== undefined) delivery.known = "expired";
      await this.project(session, outcome, undefined, signal);
      return;
    }
    if (selected.kind === "ready" && delivery !== undefined) delivery.known = "pressed";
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
      const result = await session.run(outcome, (asked) => {
        if (delivery === undefined) return;
        // The permissions changed after the press: the user is asked again.
        delete delivery.known;
        if (asked === undefined) delete delivery.asked;
        else delivery.asked = asked;
      });
      this.held.delete(job);
      pass();
      await this.after(session, outcome, result, signal, delivery);
    } catch (error) {
      learnRefusal(delivery, error);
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
      if (delivery !== undefined) this.learn(delivery, outcome, result);
      await this.project(session, outcome, undefined, signal);
      if (
        delivery !== undefined &&
        result.kind === "completed" &&
        result.automatic === true &&
        outcome.state === "completed" &&
        outcome.response_event_id === result.eventId
      ) {
        const { client, display, paired } = result;
        await this.showResult(
          session,
          previous.job_id,
          paired === undefined || client === undefined
            ? (details) =>
                sharedNoticeBody(details, automaticStatus[result.result ?? "ok"], client, display)
            : { client, permissions: paired, ...(display === undefined ? {} : { display }) },
          signal,
          delivery,
        );
      }
    }
  }

  private learn(delivery: Delivery, outcome: JobOutcome, result: PushResult): void {
    if (
      result.kind !== "completed" ||
      outcome.state !== "completed" ||
      outcome.response_event_id !== result.eventId
    )
      delivery.known = endedAs(outcome);
    else if (result.paired !== undefined) delivery.known = "paired";
    // A recorded decision can also be resumed after the user was to be asked again.
    else if ((delivery.known === "pressed" || result.pressed === true) && result.result !== "error")
      delivery.known = "delivered";
    else delivery.known = automaticStatus[result.result ?? "ok"];
  }

  /** The app that connected by bunker URI on another device before this push arrived. */
  private async pairedElsewhere({ log }: SharedSession, job: string): Promise<Pairing | undefined> {
    try {
      const pairing = (await current(log)).pairing?.({ jobId: job });
      return pairing?.state === "connected" ? pairing : undefined;
    } catch {
      return undefined;
    }
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- keep the retry lookup with the automatic result
  private async showResult(
    { account, jobs }: SharedSession,
    job: string,
    /** The body of an automatic result, or a new connection, which the user always gets to know about. */
    done: ((details: boolean) => string) | Pick<Pairing, "client" | "display" | "permissions">,
    signal: AbortSignal,
    delivery: Delivery,
  ): Promise<void> {
    if (typeof done !== "function") delivery.known = "paired";
    const settings = await notificationSettings(this.options.db, signal);
    const tag = jobTag(account, job);
    await this.present(tag, async (release) => {
      signal.throwIfAborted();
      const automatic = typeof done === "function";
      if (automatic && !settings.automatic) {
        await this.showCommon(account, job, delivery);
        return;
      }
      const spec = jobNotice(account, job, jobs.api.now(), false);
      spec.options.body = automatic
        ? done(settings.details)
        : pairingNoticeBody(settings.details, done);
      spec.options.renotify = false;
      const url = automatic ? confirmUrl(account, job, jobs.api.now()) : clientUrl(done.client);
      spec.options.data = { url, automatic: true };
      let lookup = await this.jobNotices(tag, job, delivery.instance);
      signal.throwIfAborted();
      if ("reason" in lookup) {
        await this.showCommon(account, job, delivery, false, lookup.reason);
        lookup = await this.jobNotices(tag, job, delivery.instance);
      }
      if ("reason" in lookup) return;
      const cleared = await this.clearForDisplay(lookup.notices, tag, job, {
        instance: delivery.instance,
        signal,
      });
      if (cleared !== true) {
        signal.throwIfAborted();
        await this.showCommon(
          account,
          job,
          delivery,
          false,
          cleared === null ? "lookup-unavailable" : "no-slot",
        );
        return;
      }
      signal.throwIfAborted();
      await this.showJob(
        spec,
        tag,
        job,
        "automatic",
        crypto.randomUUID(),
        release,
        signal,
        delivery,
      );
    });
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
    let projected: Pick<SharedApprovalRow, "fence" | "phase"> | undefined;
    const changed = await this.mailbox.project(
      account,
      device,
      outcome,
      pending?.record,
      acceptedBy,
      signal,
      session.jobs.api.origin,
      session.writer,
      (row) => {
        projected = row;
      },
    );
    if (changed) {
      // `pending` の行は、承認待ちを置いたトランザクションの完了の直後に書く（R1d-2 の保存の時刻）。置いた段階と fence を付ける。
      const event =
        pending === undefined
          ? "pending-cleared"
          : acceptedBy === undefined
            ? "pending"
            : "choice-accepted";
      this.options.diagnostic?.(
        event,
        outcome.job_id,
        event === "pending" && projected !== undefined
          ? { fence: projected.fence, result: projected.phase }
          : undefined,
      );
      signal.throwIfAborted();
      await this.options.changed(account, outcome.job_id, signal);
    }
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- lookup, replacement and its journal share one presentation turn
  private async showApproval(
    session: SharedSession,
    outcome: JobOutcome,
    signal: AbortSignal,
    delivery?: Delivery,
  ): Promise<void> {
    const { account, device, jobs } = session;
    const job = outcome.job_id;
    const row = await this.mailbox.readForJob({ account, device, job }, session.writer, signal);
    if (row === undefined || row.phase !== "ready" || row.fence !== outcome.approval?.fence) return;
    const { deadline, fence } = row;
    if (delivery !== undefined) delivery.known = "approval";
    const settings = await notificationSettings(this.options.db, signal);
    const foreground = await (delivery?.confirming ?? this.confirming(account, job));
    const tag = jobTag(account, job);
    if (foreground && delivery === undefined) return;
    const expire = async () => {
      await this.project(session, outcome, undefined, signal);
      signal.throwIfAborted();
      if (delivery !== undefined) {
        delivery.known = "expired";
        await this.showCommon(account, job, delivery);
      }
    };
    // oxlint-disable-next-line eslint/max-lines-per-function -- keep display and the I3c journal in one presentation turn
    await this.present(tag, async (release) => {
      signal.throwIfAborted();
      const ids = { account, job };
      if (foreground && delivery !== undefined) {
        // The early path may have already verified and started this same common attempt.
        const common = delivery.common;
        const verified =
          common === undefined &&
          "notices" in (await this.jobNotices(tag, job, delivery.instance)) &&
          (await this.replacementFor(ids, signal)) !== null;
        signal.throwIfAborted();
        if (deadline <= jobs.api.now()) delivery.known = "expired";
        const notice = common ?? this.showCommon(account, job, delivery, verified);
        const cleanup =
          deadline <= jobs.api.now()
            ? this.project(session, outcome, undefined, signal)
            : undefined;
        await Promise.all([notice, cleanup]);
        return;
      }
      const replaced = await this.replacementFor(ids, signal);
      signal.throwIfAborted();
      const lookup = await this.jobNotices(tag, job, delivery?.instance);
      signal.throwIfAborted();
      if (deadline <= jobs.api.now()) return expire();
      if ("reason" in lookup || replaced === null) {
        if (delivery !== undefined) {
          delivery.withheld = true;
          await this.showCommon(
            account,
            job,
            delivery,
            false,
            "reason" in lookup ? lookup.reason : "storage-unavailable",
          );
        }
        return;
      }
      const shown = lookup.notices;
      const sameFence = shown.filter((notice) => notificationStamp(notice)?.fence === fence);
      const alreadyVisible = this.preferredNotice(sameFence, true);
      let shownInstance =
        alreadyVisible === undefined ? undefined : notificationStamp(alreadyVisible)?.instance;
      let verified = true;
      // If the OS kept the original, keep that approval and only retire the generic copy.
      if (alreadyVisible !== undefined)
        verified =
          (await this.clearForDisplay(shown, tag, job, {
            instance: delivery?.instance,
            signal,
            keep: alreadyVisible,
          })) !== null;
      else if (
        row.approvalNotified !== true ||
        (replaced?.fence === fence &&
          shown.some((notice) => {
            const instance = notificationStamp(notice)?.instance;
            return (
              instance !== undefined &&
              (instance === replaced.instance || instance === replaced.previous)
            );
          }))
      ) {
        // Until the approval's own notice is on the screen, the end of the push has to announce it.
        if (delivery !== undefined) delivery.withheld = true;
        if (
          (await this.clearForDisplay(shown, tag, job, {
            instance: delivery?.instance,
            signal,
          })) !== true
        )
          return;
        signal.throwIfAborted();
        if (deadline <= jobs.api.now()) return expire();
        shownInstance = await this.showVerifiedApproval(
          row,
          settings.details,
          release,
          signal,
          delivery,
        );
        if (shownInstance === undefined) return;
        if (delivery !== undefined) delivery.withheld = false;
      }
      signal.throwIfAborted();
      if (replaced?.instance !== undefined)
        await this.notifications.forgetReplacement(ids, replaced.instance, signal);
      if (shownInstance !== undefined && row.notificationInstance !== shownInstance)
        await this.mailbox.markApprovalNotified(row, signal, session.writer, shownInstance);
      if (delivery !== undefined)
        await this.showCommon(
          account,
          job,
          delivery,
          verified && (row.approvalNotified === true || alreadyVisible !== undefined),
        );
    });
  }

  private async showVerifiedApproval(
    {
      account,
      job,
      deadline,
      fence,
      client,
      display,
    }: Pick<SharedApprovalRow, "account" | "job" | "deadline" | "fence" | "client" | "display">,
    details: boolean,
    release: () => void,
    signal: AbortSignal | undefined,
    delivery?: Delivery,
  ): Promise<string | undefined> {
    const spec = jobNotice(account, job, deadline, true);
    spec.options.body = sharedNoticeBody(details, "approval", client, display);
    spec.options.renotify = false;
    spec.options.data = { url: confirmUrl(account, job, deadline), approvalFence: fence };
    const instance = crypto.randomUUID();
    if (
      !(await this.showJob(
        spec,
        jobTag(account, job),
        job,
        "approval",
        instance,
        release,
        signal,
        delivery,
      ))
    )
      return undefined;
    notify(this.options, "approval_requested", job);
    return instance;
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- one reservation is owned by the issue callback or canceled before dispatch
  private async showJob(
    spec: ReturnType<typeof jobNotice>,
    tag: string,
    job: string,
    kind: "general" | "approval" | "automatic",
    instance: string,
    release: () => void,
    signal?: AbortSignal,
    delivery?: Delivery,
    settle?: (shown: boolean) => void,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    const reservation = this.options.notifier.beginJobDisplay(tag, instance);
    const reserved = await this.withNotificationCache(() => reservation);
    const finish = (shown: boolean) =>
      this.withNotificationCache(() =>
        this.options.notifier.finishJobDisplay(tag, instance, shown),
      );
    if (reserved !== true) {
      if (reserved === null) {
        const cleanup = reservation.then((saved) => (saved ? finish(false) : null));
        cleanup.catch(() => {});
        this.options.adopt?.(cleanup);
      }
      return false;
    }
    let issued = false;
    try {
      signal?.throwIfAborted();
      if (
        kind === "general" &&
        delivery !== undefined &&
        (delivery.shown !== undefined || Date.now() >= delivery.until)
      )
        return false;
      const replacement =
        isRecord(spec.options.data) && spec.options.data["approvalReplacement"] === true;
      issued = true;
      const display = this.show(spec, job, kind, instance, {
        attempt: delivery?.instance ?? instance,
        reason: replacement ? "replacement" : kind,
        temporary: kind === "general" && !replacement,
        signal,
      }).then(async (shown) => {
        if (shown && delivery !== undefined)
          delivery.shown = kind === "general" ? "general" : "final";
        await finish(shown);
        settle?.(shown);
        return shown;
      });
      release();
      // The callback owns its reservation even when this presentation moves on.
      if (delivery === undefined || kind !== "general") return await display;
      const result = await this.within(display, Math.max(0, delivery.until - Date.now()));
      if (result === null)
        this.options.diagnostic?.("notice-display-timeout", job, { attempt: delivery.instance });
      return result === true;
    } finally {
      if (!issued) await finish(false);
    }
  }

  private async show(
    spec: ReturnType<typeof jobNotice>,
    job: string,
    kind: "general" | "temporary" | "approval" | "automatic",
    instance: string,
    details: NonNullable<Parameters<NotificationCleanup["show"]>[2]>,
  ): Promise<boolean> {
    this.options.diagnostic?.(`notice-${kind}`, job, { attempt: details.attempt ?? instance });
    try {
      await this.options.notifier.show(spec, instance, details);
      return true;
    } catch (error) {
      if (error === commonDisplaySuperseded) return false;
      this.options.diagnostic?.("notification-failed", job, {
        attempt: details.attempt ?? instance,
      });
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
    limit = WORK_MS,
  ): Promise<T | undefined> {
    const tenure = new Tenure(2000);
    const controller = new AbortController();
    const cutoff = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      controller.abort();
      tenure.startRelease();
      cutoff.resolve();
    }, limit);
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
      // Past the cutoff the work may still be writing: the event keeps it.
      this.options.adopt?.(work);
    }
  }
}
