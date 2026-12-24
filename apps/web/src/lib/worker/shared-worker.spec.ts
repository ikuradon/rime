/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, import/max-dependencies, typescript/no-unsafe-type-assertion -- share the logged SW and mailbox fixture */
// oxlint-disable vitest/no-conditional-in-test -- fail explicitly when an expected form is missing
import { currentSyncRules, type JobOutcome } from "@rime/api-types";
import { describe, expect, test, vi } from "vite-plus/test";
import { ApiClient, ApiFailure } from "../api/index.ts";
import { serverInfo } from "../api/test-support.ts";
import type { PushResult } from "../signer/index.ts";
import type { Jobs } from "../signer/jobs.ts";
import type { StageNotifier } from "../signer/stage.ts";
import type { Pairing, PermissionLog, PermissionSnapshot } from "../sync/types.ts";
import type { ApprovalPending } from "../sync/shared-types.ts";
import { approvalKey, emptySharedState } from "../sync/shared-state.ts";
import { displayHash } from "../sync/shared-wire.ts";
import { STORES, observeCurrentDevice, saveNotificationSetting } from "../storage/index.ts";
import {
  rawCommit,
  rawGet,
  rawPut,
  freshFactory,
  hex,
  must,
  stallTransactions,
  tab,
} from "../storage/test-support.ts";
import { SharedLocks } from "./handoff-e2e-locks.ts";
import {
  approvalFixture,
  approvalFixtureOrigin,
  seedCurrentAccount,
} from "../storage/test-job-support.ts";
import { clearSharedMailboxIn } from "../storage/shared-mailbox.ts";
import { SharedWorker, type SharedSession } from "./shared-worker.ts";
import { EventScopes } from "./event-scope.ts";
import { approvalDelivery } from "./approval-delivery.ts";
import { notificationStamp, NotificationCleanup } from "./notification-cleanup.ts";
import { NotificationMailbox } from "./notification-mailbox.ts";
import { recordCleanup } from "../storage/notification-mailbox.ts";
import { confirmUrl, jobLockName } from "../ui/confirm-contract.ts";
import {
  jobNotice,
  jobTag,
  NOTICE_ASK,
  NOTICE_SHARED_JOB,
  NOTICE_WORKING,
  JOB_NOTICES,
  UPDATE_TAG,
  updateNotice,
  type NoticeSpec,
} from "./notice.ts";

const account = hex(1);
const device = hex(2);
const job = hex(3);
const client = hex(4);
const display = { appName: "safe", method: "connect" };
const deadline = 1000;
const stop = new AbortController().signal;
const wait: JobOutcome = {
  job_id: job,
  state: "awaiting_approval",
  approval: { fence: 1, deadline },
  session_applied: false,
};
const pending: ApprovalPending = {
  kind: "approval_pending",
  jobId: job,
  approvalFence: 1,
  client,
  requestId: "r",
  requestHash: hex(5),
  display,
  displayHash: displayHash(display),
  expiryResponseEventId: hex(6),
  validUntilMax: 4000,
};
const push = { type: "job", account_id: account, job_id: job, deadline } as const;
const requestUrl = confirmUrl(account, job, deadline);
const noOp = () => Promise.resolve();

async function rig() {
  const factory = freshFactory();
  const db = tab(factory);
  await seedCurrentAccount(db, device, account);
  const mailbox = approvalFixture(db);
  const locks = new SharedLocks();
  const key = approvalKey(pending);
  const shared = emptySharedState();
  shared.pendingApprovals.set(key, {
    author: device,
    originSeq: 1,
    createdAt: 100,
    record: pending,
  });
  let outcome = wait;
  let afterOpen: (() => Promise<void>) | undefined;
  let narrowing = 0;
  let now = 100;
  const signals: AbortSignal[] = [];
  const run = vi.fn<SharedSession["run"]>(() => Promise.resolve({ kind: "ignored" }));
  const show = vi.fn<(spec: NoticeSpec, instance?: string) => Promise<void>>(noOp);
  const reserve = vi.fn<NotificationCleanup["reserve"]>(noOp);
  const current = vi.fn<NotificationCleanup["current"]>(() => Promise.resolve([]));
  const syncClock = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
  const changed = vi.fn<typeof noOp>(noOp);
  const report = vi.fn<(where: string, error: unknown) => void>();
  const stage = vi.fn<StageNotifier>();
  const inspect = vi.fn<(job: string) => Promise<JobOutcome>>(() => Promise.resolve(outcome));
  const written = vi.fn<NonNullable<PermissionLog["appendApproval"]>>((_snapshot, record) => {
    if (record.kind !== "approval_choice") throw new Error("unexpected draft");
    shared.choices.set(key, { author: device, originSeq: 2, createdAt: 100, record });
    return Promise.resolve({ result: "appended", seq: 2 });
  });
  const paired = vi.fn<NonNullable<PermissionSnapshot["pairing"]>>();
  /** What the log has decided and not settled yet. */
  const unsettled = new Map<string, unknown>();
  const catchUp: PermissionLog["catchUp"] = () =>
    Promise.resolve({
      result: "current",
      snapshot: {
        shared,
        members: [device],
        lastNarrowing: () => narrowing,
        pending: unsettled,
        pairing: paired,
      } as unknown as PermissionSnapshot,
    });
  const make = (
    notifier?: NotificationCleanup,
    deliver: ReturnType<typeof approvalDelivery> = changed,
    diagnostic?: ConstructorParameters<typeof SharedWorker>[0]["diagnostic"],
    confirming?: ConstructorParameters<typeof SharedWorker>[0]["confirming"],
    extra: Partial<ConstructorParameters<typeof SharedWorker>[0]> = {},
  ) =>
    new SharedWorker({
      ...extra,
      db,
      origin: approvalFixtureOrigin,
      now: () => now,
      locks,
      changed: deliver,
      report,
      stage,
      ...(diagnostic === undefined ? {} : { diagnostic }),
      ...(confirming === undefined ? {} : { confirming }),
      syncClock,
      notifier:
        notifier ??
        ({
          current,
          show,
          reserve,
          observeJob: () => Promise.resolve(true),
          beginJobDisplay: () => Promise.resolve(true),
          finishJobDisplay: noOp,
        } as unknown as NotificationCleanup),
      open: async (signal) => {
        signals.push(signal);
        // Like the product session, capture the reference when the session's log is opened.
        const opened = await observeCurrentDevice(db, approvalFixtureOrigin, { key: device });
        await afterOpen?.();
        return {
          account,
          device,
          ...(opened === undefined ? {} : { current: opened }),
          jobs: {
            api: { now: () => now, origin: approvalFixtureOrigin },
            outcome: inspect,
          } as unknown as Jobs,
          log: { catchUp, appendApproval: written } as unknown as PermissionLog,
          run,
          close() {},
        };
      },
    });
  return {
    db,
    pageDb: () => tab(factory),
    mailbox,
    locks,
    signals,
    run,
    show,
    reserve,
    syncClock,
    changed,
    report,
    stage,
    inspect,
    written,
    shared,
    current,
    paired,
    unsettled,
    make,
    outcome(next: JobOutcome) {
      outcome = next;
    },
    narrow(seq: number) {
      narrowing = seq;
    },
    time(value: number) {
      now = value;
    },
    afterOpen(next: () => Promise<void>) {
      afterOpen = next;
    },
  };
}

async function savePreferences(
  db: Parameters<typeof saveNotificationSetting>[0],
  details: boolean,
  automatic: boolean,
): Promise<void> {
  const current = must(await observeCurrentDevice(db, approvalFixtureOrigin, { account }));
  await saveNotificationSetting(db, current, "details", !details);
  await saveNotificationSetting(db, current, "automatic", !automatic);
  await saveNotificationSetting(db, current, "details", details);
  expect(await saveNotificationSetting(db, current, "automatic", automatic)).toEqual({
    details,
    automatic,
  });
}

test("a stuck direct-delivery lookup leaves the approval notice and job lock available", async () => {
  const r = await rig();
  const origin = "https://rime.example";
  const postMessage = vi.fn<(hint: unknown) => void>();
  const broadcast = vi.fn<(hint: unknown) => void>();
  const local = vi.fn<(event: string) => void>();
  const started = Promise.withResolvers<void>();
  const lookup =
    Promise.withResolvers<readonly { url: string; postMessage(hint: unknown): void }[]>();
  const deliver = approvalDelivery(
    {
      matchAll: () => {
        started.resolve();
        return lookup.promise;
      },
    },
    origin,
    { postMessage: broadcast },
    { local },
  );
  const work = r.make(undefined, deliver).push(push);
  await started.promise;
  expect(broadcast).toHaveBeenCalledExactlyOnceWith({ type: "approval.changed", account, job });
  expect(r.locks.free).toBe(false);
  await work;
  expect(r.show.mock.calls[0]?.[0].options).toMatchObject({ requireInteraction: true });
  expect(r.locks.free).toBe(true);
  expect(local).toHaveBeenCalledWith("approval-message-failed", { job });
  lookup.resolve([{ url: origin, postMessage }]);
  await lookup.promise;
  expect(postMessage).not.toHaveBeenCalled();
});

test("aborting the job releases a pending lookup and prevents direct delivery from late results", async () => {
  const origin = "https://rime.example";
  const postMessage = vi.fn<(hint: unknown) => void>();
  const broadcast = vi.fn<(hint: unknown) => void>();
  const local = vi.fn<(event: string) => void>();
  const lookup =
    Promise.withResolvers<readonly { url: string; postMessage(hint: unknown): void }[]>();
  const signal = new AbortController();
  const deliver = approvalDelivery(
    { matchAll: () => lookup.promise },
    origin,
    { postMessage: broadcast },
    { local },
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const failure = vi.fn<(error: unknown) => void>();
    const delivery = deliver(account, job, signal.signal).catch(failure);
    expect(broadcast).toHaveBeenCalledOnce();
    signal.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(failure).toHaveBeenCalledWith(expect.objectContaining({ name: "AbortError" }));
    await delivery;
    lookup.resolve([{ url: origin, postMessage }]);
    await lookup.promise;
    expect(postMessage).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalledWith("approval-message-failed", { job });
  } finally {
    vi.useRealTimers();
  }
});

test("R2: a pending approval is the first notice and a later push only needs a common notice", async () => {
  const r = await rig();
  await r.mailbox.project(account, device, wait, pending, undefined, stop);
  await r.make().push(push);
  expect(r.show.mock.calls.map(([spec]) => spec.options.body)).toEqual([
    "04040404…040404 · 接続の承認が必要です",
  ]);
  expect(r.show.mock.calls[0]?.[0].options).toMatchObject({
    tag: jobTag(account, job),
    renotify: false,
    requireInteraction: true,
    data: { approvalFence: 1 },
  });
  expect(await r.mailbox.read({ account, device, job })).toMatchObject({ approvalNotified: true });
  // The device dismisses the notice and restarts its worker.
  const restarted = r.make();
  await restarted.tick(account);
  await restarted.resume(account, job);
  await restarted.push(push);
  expect(r.show.mock.calls.map(([spec]) => spec.options.body)).toEqual([
    "04040404…040404 · 接続の承認が必要です",
    NOTICE_ASK,
  ]);
  expect(r.show.mock.lastCall?.[0].options).toMatchObject({
    tag: UPDATE_TAG,
    data: { url: requestUrl },
  });
  expect(r.show.mock.lastCall?.[0].options.silent).toBe(true);
});

const asked = { fence: 1, client, display };

test("the asking device shows the approval when the server's reply to the wait is lost", async () => {
  const r = await rig();
  r.outcome({ job_id: job, state: "open", session_applied: false });
  r.run.mockImplementationOnce((_outcome, asking) => {
    asking?.(asked);
    return Promise.reject(new Error("reply lost"));
  });
  const platform = notificationRig();
  const sw = r.make(platform.notifier);
  await sw.push(push);
  expect(platform.optionsShown).toMatchObject([
    {
      tag: jobTag(account, job),
      body: "04040404…040404 · 接続の承認が必要です",
      data: { url: requestUrl, approvalFence: 1 },
    },
  ]);
  // The server had recorded the wait. Reading it later adds the form, not a second notice.
  r.outcome(wait);
  await sw.tick(account);
  expect(await r.mailbox.read({ account, device, job })).toMatchObject({ phase: "ready" });
  expect(platform.optionsShown).toHaveLength(1);
});

test.each([
  { details: true, body: "04040404…040404 · 接続の承認が必要です" },
  { details: false, body: NOTICE_ASK },
])(
  "a late reply to the wait does not hide the approval at the budget (details: $details)",
  async ({ details, body }) => {
    const r = await rig();
    await savePreferences(r.pageDb(), details, false);
    r.outcome({ job_id: job, state: "open", session_applied: false });
    const reply = Promise.withResolvers<PushResult>();
    r.run.mockImplementationOnce((_outcome, asking) => {
      asking?.(asked);
      return reply.promise;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pushed = r.make().push(push);
      await vi.waitFor(() => {
        expect(r.run).toHaveBeenCalledOnce();
      });
      await vi.advanceTimersByTimeAsync(3900);
      expect(r.show).not.toHaveBeenCalled();
      // Small steps: the settings are read from real storage while the time is fake.
      await vi.waitFor(
        () => {
          expect(r.show).toHaveBeenCalledOnce();
        },
        { interval: 5, timeout: 4000 },
      );
      expect(r.show.mock.lastCall?.[0].options).toMatchObject({ body, data: { url: requestUrl } });
      reply.resolve({ kind: "released" });
      await pushed;
      expect(r.show).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  },
);

test("the approval follows the neutral notice when the signer asks late and the reply is lost", async () => {
  const r = await rig();
  r.outcome({ job_id: job, state: "open", session_applied: false });
  const ask = Promise.withResolvers<void>();
  r.run.mockImplementationOnce(async (_outcome, asking) => {
    await ask.promise;
    asking?.(asked);
    throw new Error("reply lost");
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pushed = r.make().push(push);
    await vi.waitFor(() => {
      expect(r.run).toHaveBeenCalledOnce();
    });
    await vi.advanceTimersByTimeAsync(4900);
    // Small steps: the settings are read from real storage while the time is fake.
    const shown = (times: number) =>
      vi.waitFor(
        () => {
          expect(r.show).toHaveBeenCalledTimes(times);
        },
        { interval: 5, timeout: 4000 },
      );
    await shown(1);
    ask.resolve();
    await shown(2);
    await pushed;
    expect(r.show.mock.calls.map(([spec]) => spec.options.body)).toEqual([
      NOTICE_WORKING,
      "04040404…040404 · 接続の承認が必要です",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test("the approval text also shows when the page never answers and the reply to the wait is lost", async () => {
  const r = await rig();
  const unanswered = Promise.withResolvers<boolean>().promise;
  r.outcome({ job_id: job, state: "open", session_applied: false });
  r.run.mockImplementationOnce((_outcome, asking) => {
    asking?.(asked);
    return Promise.reject(new Error("reply lost"));
  });
  await r.make(undefined, undefined, undefined, () => unanswered).push(push);
  expect(r.show.mock.calls.map(([spec]) => spec.options)).toMatchObject([
    { tag: UPDATE_TAG, body: NOTICE_ASK, data: { url: requestUrl } },
  ]);
});

test("a wait the server refused leaves the neutral notice", async () => {
  const r = await rig();
  r.outcome({ job_id: job, state: "open", session_applied: false });
  r.run.mockImplementationOnce((_outcome, asking) => {
    asking?.(asked);
    asking?.();
    return Promise.reject(new Error("lease lost"));
  });
  await r.make().push(push);
  expect(r.show.mock.calls.map(([spec]) => spec.options.body)).toEqual([NOTICE_SHARED_JOB]);
});

test.each([
  { recorded: true, body: JOB_NOTICES.pressed },
  { recorded: false, body: NOTICE_SHARED_JOB },
])(
  "a push after a press says that the press is handled only if it is recorded ($recorded)",
  async ({ recorded, body }) => {
    const r = await rig();
    const sw = r.make();
    await sw.tick(account);
    const row = must(await r.mailbox.read({ account, device, job }));
    await r.mailbox.submit(row, { action: "deny" }, 100);
    r.show.mockClear();
    if (!recorded) r.written.mockRejectedValueOnce(new Error("offline"));
    await sw.push(push);
    expect(r.show.mock.calls.map(([spec]) => spec.options.body)).toEqual([body]);
  },
);

test("opening Rime starts a request that no push finished, by the same path as a push", async () => {
  const r = await rig();
  r.outcome({ job_id: job, state: "open", session_applied: false });
  const sw = r.make();
  await sw.resume(account, job);
  expect(r.run).toHaveBeenCalledOnce();
  // A tick lists only what this device already knows about, and an ended request has nothing to start.
  await sw.tick(account);
  r.outcome({ job_id: job, state: "closed", session_applied: false });
  await sw.resume(account, job);
  expect(r.run).toHaveBeenCalledOnce();
});

test("a rejected job fence emits a fixed diagnostic and skips the outcome request", async () => {
  const r = await rig();
  const diagnostic =
    vi.fn<NonNullable<ConstructorParameters<typeof SharedWorker>[0]["diagnostic"]>>();
  try {
    await rawCommit(r.db, [STORES.deviceAccounts], (tx) => {
      tx.objectStore(STORES.deviceAccounts).clear();
    });
    await r.make(undefined, undefined, diagnostic).resume(account, job);
    expect(diagnostic.mock.calls).toEqual([
      ["resume", job],
      ["job-fence-rejected", job],
    ]);
    expect(r.inspect).not.toHaveBeenCalled();
    expect(r.report).not.toHaveBeenCalled();
  } finally {
    r.db.close();
  }
});

test("a session opened before a pin change cannot fence the job with the later revision", async () => {
  const r = await rig();
  const diagnostic =
    vi.fn<NonNullable<ConstructorParameters<typeof SharedWorker>[0]["diagnostic"]>>();
  try {
    // A registration Writer replaces or clears the pin after the session read it: the revision moves on.
    r.afterOpen(() =>
      rawCommit(r.db, [STORES.meta], (tx) => {
        tx.objectStore(STORES.meta).put({ v: 5, revision: 7 }, "current-device-revision");
      }),
    );
    await r.make(undefined, undefined, diagnostic).resume(account, job);
    expect(diagnostic.mock.calls).toEqual([
      ["resume", job],
      ["job-fence-rejected", job],
    ]);
    expect(r.inspect).not.toHaveBeenCalled();
    expect(r.report).not.toHaveBeenCalled();
  } finally {
    r.db.close();
  }
});

test("R2: a push waits briefly for the job lock and publishes the approval notice", async () => {
  const r = await rig();
  const release = Promise.withResolvers<void>();
  const locked = r.locks.request(
    jobLockName(account, job),
    { ifAvailable: true },
    () => release.promise,
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const delivery = r.make().push(push);
    await vi.advanceTimersByTimeAsync(0);
    expect(r.show).not.toHaveBeenCalled();
    expect(r.inspect).not.toHaveBeenCalled();
    release.resolve();
    await locked;
    await vi.advanceTimersByTimeAsync(100);
    await delivery;
    expect(r.show).toHaveBeenCalledOnce();
    expect(r.show.mock.calls[0]?.[0].options).toMatchObject({ requireInteraction: true });
  } finally {
    vi.useRealTimers();
  }
});

test("a second push keeps the existing approval and reserves a silent common notice", async () => {
  const r = await rig();
  const { notifier, displayed, shown, optionsShown } = notificationRig();
  const sw = r.make(notifier);
  await sw.tick(account);
  const tag = jobTag(account, job);
  const approval = displayed.get(tag);
  await sw.push(push);
  expect(shown).toHaveLength(2);
  expect(optionsShown.at(-1)).toMatchObject({
    tag: UPDATE_TAG,
    renotify: false,
    body: NOTICE_ASK,
    silent: true,
  });
  expect(displayed.get(tag)).toBe(approval);
  expect(displayed.get(UPDATE_TAG)?.data).toMatchObject({ url: requestUrl });
  expect(displayed.get(tag)).toMatchObject({
    tag,
    data: { approvalFence: 1 },
  });
});

test("G2: does not restore an approval that expires during the visibility check", async () => {
  const r = await rig();
  const { notifier, displayed, current, shown } = notificationRig();
  const sw = r.make(notifier);
  await sw.tick(account);
  current.mockImplementationOnce(() => {
    r.time(deadline);
    return Promise.resolve([...displayed.values()]);
  });
  await sw.push(push);
  expect(shown).toHaveLength(2);
  expect(displayed.get(UPDATE_TAG)?.data).not.toHaveProperty("approvalFence");
  expect(await r.mailbox.read({ account, device, job })).toBeUndefined();
  expect(await new NotificationMailbox(r.db).replacementFor({ account, job })).toBeUndefined();
});

function notificationRig({
  replaceByTag = true,
  refuseEarlyClose = false,
  closeByTag = false,
  slotAvailable = (_tag: string) => noOp(),
} = {}) {
  const displayed = new Map<string, Awaited<ReturnType<NotificationCleanup["current"]>>[number]>();
  const instances = new Set<Awaited<ReturnType<NotificationCleanup["current"]>>[number]>();
  const listing = () => (replaceByTag ? [...displayed.values()] : [...instances]);
  const shown: unknown[] = [];
  const optionsShown: NotificationOptions[] = [];
  const sequence: string[] = [];
  const cleanupClose = vi.fn<(instance: string, tag: string) => void>();
  const journal = new Map<string, Response>();
  const current = vi.fn<ConstructorParameters<typeof NotificationCleanup>[0]["getNotifications"]>(
    (filter) =>
      Promise.resolve(
        listing().filter(({ tag }) => filter?.tag === undefined || tag === filter.tag),
      ),
  );
  const restart = () =>
    new NotificationCleanup(
      {
        getNotifications: current,
        showNotification: (_title, options) => {
          const data: unknown = options?.data;
          const next = {
            data,
            tag: options?.tag ?? "",
            close: () => {
              const target = closeByTag ? displayed.get(next.tag) : next;
              if (target === undefined) return;
              const stamp = notificationStamp(target);
              if (refuseEarlyClose && stamp !== null && Date.now() - stamp.shownAt < 31_000) return;
              sequence.push(`close ${next.tag}`);
              instances.delete(target);
              if (displayed.get(next.tag) === target) displayed.delete(next.tag);
            },
          };
          displayed.set(next.tag, next);
          instances.add(next);
          sequence.push(`show ${next.tag}`);
          shown.push(data);
          if (options !== undefined) optionsShown.push(options);
          return noOp();
        },
      },
      {
        has: () => Promise.resolve(journal.size > 0),
        open: () =>
          Promise.resolve({
            keys: () => Promise.resolve([...journal.keys()].map((url) => new Request(url))),
            match: (url) => Promise.resolve(journal.get(url)?.clone()),
            put: (url, response) => {
              journal.set(url, response);
              return noOp();
            },
            delete: (url) => Promise.resolve(journal.delete(url)),
          }),
      },
      "https://rime.example",
      false,
      cleanupClose,
      slotAvailable,
    );
  return {
    notifier: restart(),
    restart,
    displayed,
    shown,
    optionsShown,
    current,
    listing,
    sequence,
    cleanupClose,
  };
}

test("G1: slow common-tag sweeps leave one U by the deadline and no late retries", async () => {
  const r = await rig();
  const { notifier, current, optionsShown, displayed, listing } = notificationRig({
    closeByTag: true,
  });
  const diagnostic =
    vi.fn<NonNullable<ConstructorParameters<typeof SharedWorker>[0]["diagnostic"]>>();
  const sync = Promise.withResolvers<boolean>();
  r.syncClock.mockReturnValueOnce(sync.promise);
  const worker = r.make(notifier, undefined, diagnostic, () => Promise.resolve(true));
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    vi.setSystemTime(0);
    await notifier.show(updateNotice(), "old-common");
    await notifier.reserve("old-common");
    vi.setSystemTime(32_000);
    let first = true;
    current.mockImplementation((filter) => {
      if (filter?.tag !== UPDATE_TAG) return Promise.resolve(listing());
      if (first) {
        first = false;
        displayed.delete(UPDATE_TAG);
      }
      return new Promise((resolve) => {
        setTimeout(() => {
          resolve([]);
        }, 249);
      });
    });

    const pushWork = worker.push(push);
    await vi.advanceTimersByTimeAsync(1_400);
    const sweeping = Promise.all(Array.from({ length: 7 }, () => notifier.collect()));
    await vi.advanceTimersByTimeAsync(1_000);
    sync.reject(new Error("clock unavailable"));
    await vi.advanceTimersByTimeAsync(100);
    await pushWork;

    const byDeadline = optionsShown.slice(1).map(({ tag }) => tag);
    const visibleAtDeadline = displayed.has(UPDATE_TAG);
    const unshown = diagnostic.mock.calls.some(([event]) => event === "notice-push-unshown");
    await vi.advanceTimersByTimeAsync(1_600);
    await sweeping;
    expect({
      byDeadline,
      visibleAtDeadline,
      unshown,
      afterSweeping: optionsShown.slice(1).map(({ tag }) => tag),
    }).toEqual({
      byDeadline: [UPDATE_TAG],
      visibleAtDeadline: true,
      unshown: false,
      afterSweeping: [UPDATE_TAG],
    });
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  { releaseAt: 5800, visible: 1 },
  // Only the first attempt may still show after the deadline: a late notice is better than none.
  { releaseAt: 6000, visible: 0 },
])(
  "G1: rechecks permission to issue a delayed U at $releaseAt ms",
  async ({ releaseAt, visible }) => {
    const r = await rig();
    const { notifier, optionsShown } = notificationRig();
    const sync = Promise.withResolvers<boolean>();
    const release = Promise.withResolvers<void>();
    r.syncClock.mockReturnValueOnce(sync.promise);
    const worker = r.make(notifier, undefined, undefined, () => Promise.resolve(true));
    const show = notifier.show;
    const issued: Promise<void>[] = [];
    const hold = (...args: Parameters<NotificationCleanup["show"]>) => {
      const work = release.promise.then(() => show(...args));
      issued.push(work);
      return work;
    };
    // Every U is delayed in the deadline case. Otherwise a later U succeeds while the first waits.
    const showRequest = vi.spyOn(notifier, "show").mockImplementationOnce(hold);
    if (visible === 0) showRequest.mockImplementation(hold);

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const work = worker.push(push);
      await vi.advanceTimersByTimeAsync(releaseAt);
      expect(optionsShown).toHaveLength(visible);
      expect(issued.length).toBeGreaterThan(0);
      release.resolve();
      sync.reject(new Error("clock unavailable"));
      await Promise.allSettled(issued);
      await vi.advanceTimersByTimeAsync(6000 - releaseAt);
      await work;
      expect(optionsShown).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("a push whose worker was suspended past the deadline still ends with a notice", async () => {
  const r = await rig();
  const { notifier, optionsShown } = notificationRig();
  const sync = Promise.withResolvers<boolean>();
  r.syncClock.mockReturnValueOnce(sync.promise);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const work = r.make(notifier).push(push);
    vi.setSystemTime(Date.now() + 20_000);
    await vi.advanceTimersByTimeAsync(5_500);
    expect(optionsShown).toMatchObject([{ body: NOTICE_SHARED_JOB }]);
    sync.reject(new Error("clock unavailable"));
    await work;
  } finally {
    vi.useRealTimers();
  }
});

test.each([false, true])(
  "R2: the budget holds during a slow outcome and replaces the generic by individual close (OS refuses: %s)",
  async (refuseEarlyClose) => {
    const r = await rig();
    const platform = notificationRig({ replaceByTag: false, refuseEarlyClose });
    const diagnostic =
      vi.fn<NonNullable<ConstructorParameters<typeof SharedWorker>[0]["diagnostic"]>>();
    const sw = r.make(platform.notifier, undefined, diagnostic);
    const outcome = Promise.withResolvers<JobOutcome>();
    r.inspect.mockReturnValueOnce(outcome.promise);
    const tag = jobTag(account, job);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const handling = sw.push(push);
      await vi.advanceTimersByTimeAsync(4999);
      expect(platform.listing()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => {
        expect(platform.optionsShown).toMatchObject([{ body: NOTICE_SHARED_JOB, tag }]);
      });
      outcome.resolve(wait);
      await handling;
      expect(platform.listing().filter((notice) => notice.tag === tag)).toHaveLength(
        refuseEarlyClose ? 2 : 1,
      );
      expect(platform.sequence.slice(0, 3)).toEqual(
        refuseEarlyClose
          ? [`show ${tag}`, `show ${tag}`]
          : [`show ${tag}`, `close ${tag}`, `show ${tag}`],
      );
      await sw.push(push);
      expect(platform.optionsShown.at(-1)).toMatchObject({
        tag: UPDATE_TAG,
        body: NOTICE_ASK,
      });
      expect(platform.listing().filter((notice) => notice.tag === tag)).toHaveLength(
        refuseEarlyClose ? 2 : 1,
      );
      const extraDeliveries: unknown[] = [];
      if (refuseEarlyClose) {
        const release = Promise.withResolvers<void>();
        const locked = r.locks.request(tag, { ifAvailable: true }, () => release.promise);
        try {
          const overflow = sw.push(push);
          await vi.advanceTimersByTimeAsync(300);
          await overflow;
          extraDeliveries.push({
            tag: platform.optionsShown.at(-1)?.tag,
            silent: platform.optionsShown.at(-1)?.silent,
            scoped: platform.listing().filter((notice) => notice.tag === tag).length,
            replacement: await new NotificationMailbox(r.db).replacementFor({ account, job }),
          });
        } finally {
          release.resolve();
          await locked;
        }
      }
      expect(extraDeliveries).toEqual(
        refuseEarlyClose
          ? [{ tag: UPDATE_TAG, silent: undefined, scoped: 2, replacement: undefined }]
          : [],
      );
      await vi.advanceTimersByTimeAsync(31_000);
      await platform.notifier.collect();
      expect(platform.listing().map((notice) => notificationStamp(notice)?.fence)).toEqual([1]);
      expect(platform.cleanupClose).toHaveBeenCalledWith(expect.any(String), UPDATE_TAG);
      expect(
        diagnostic.mock.calls.filter(([event]) => event === "notice-close-pending"),
      ).toHaveLength(refuseEarlyClose ? 3 : 0);
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each([false, true])(
  "R2: another push while the original generic waits leaves room for the approval (OS refuses: %s)",
  async (refuseEarlyClose) => {
    const r = await rig();
    const tag = jobTag(account, job);
    const platform = notificationRig({ replaceByTag: false, refuseEarlyClose });
    const sw = r.make(platform.notifier);
    const outcome = Promise.withResolvers<JobOutcome>();
    r.inspect.mockReturnValueOnce(outcome.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const first = sw.push(push);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => {
        expect(platform.optionsShown).toHaveLength(1);
      });
      const second = sw.push(push);
      // It waits for the first one's result as long as its own notice may wait.
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => {
        expect(platform.optionsShown).toHaveLength(2);
      });
      await second;
      expect(platform.listing().filter((notice) => notice.tag === tag)).toHaveLength(1);
      outcome.resolve(wait);
      await first;
      expect(platform.optionsShown.at(-1)).toMatchObject({ data: { approvalFence: 1 } });
      expect(platform.listing().filter((notice) => notice.tag === tag)).toHaveLength(
        refuseEarlyClose ? 2 : 1,
      );
      await vi.advanceTimersByTimeAsync(31_000);
      await platform.notifier.collect();
      expect(platform.listing().map((notice) => notificationStamp(notice)?.fence)).toEqual([1]);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("R2: lock contention still shows a notice and an exception does not skip delivery", async () => {
  const r = await rig();
  const release = Promise.withResolvers<void>();
  const locked = r.locks.request(
    jobLockName(account, job),
    { ifAvailable: true },
    () => release.promise,
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const blocked = r.make().push(push);
    await vi.waitFor(() => {
      expect(r.show).toHaveBeenCalledOnce();
    });
    await blocked;
    expect(r.inspect).not.toHaveBeenCalled();
    expect(r.show.mock.lastCall?.[0].options.body).toBe(NOTICE_SHARED_JOB);
    release.resolve();
    await locked;
    r.syncClock.mockRejectedValueOnce(new Error("clock unavailable"));
    await r.make().push(push);
    expect(r.show).toHaveBeenCalledTimes(2);
  } finally {
    release.resolve();
    await locked;
    vi.useRealTimers();
  }
});

test.each([
  { lookup: "available", silent: true },
  { lookup: "unavailable", silent: undefined },
])(
  "L59: lock contention with a visible form when the notification list is $lookup",
  async ({ lookup, silent }) => {
    const r = await rig();
    if (lookup === "unavailable")
      r.current.mockRejectedValue(new Error("notification lookup unavailable"));
    const confirming = vi.fn<(account: string, job: string) => Promise<boolean>>(() =>
      Promise.resolve(true),
    );
    const release = Promise.withResolvers<void>();
    const locked = r.locks.request(
      jobLockName(account, job),
      { ifAvailable: true },
      () => release.promise,
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const blocked = r.make(undefined, undefined, undefined, confirming).push(push);
      await vi.waitFor(() => {
        expect(r.show).toHaveBeenCalledOnce();
      });
      await blocked;
      expect(r.inspect).not.toHaveBeenCalled();
      expect(r.current).toHaveBeenCalled();
      expect(confirming).toHaveBeenCalledWith(account, job);
      const options = r.show.mock.lastCall?.[0].options;
      expect(options).toMatchObject({ tag: UPDATE_TAG, body: NOTICE_SHARED_JOB });
      expect(options?.silent).toBe(silent);
    } finally {
      release.resolve();
      await locked;
      vi.useRealTimers();
    }
  },
);

test("R2: the visible form gets a silent common notice without marking approval as displayed", async () => {
  const r = await rig();
  const confirming = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
  const sw = r.make(undefined, undefined, undefined, confirming);
  await sw.push(push);
  await sw.tick(account);
  expect(r.show).toHaveBeenCalledOnce();
  expect(r.show.mock.lastCall?.[0].options).toMatchObject({
    tag: UPDATE_TAG,
    body: NOTICE_ASK,
    silent: true,
  });
  expect(await r.mailbox.read({ account, device, job })).not.toHaveProperty("approvalNotified");
  confirming.mockResolvedValue(false);
  await sw.push(push);
  expect(r.show.mock.lastCall?.[0].options).toMatchObject({ data: { approvalFence: 1 } });
});

test.each(["lookup failure", "lookup timeout", "journal timeout"])(
  "L59: a missing approval remains pending during %s and displays on recovery",
  async (failure) => {
    const r = await rig();
    const platform = notificationRig({ replaceByTag: false });
    const read = platform.current.getMockImplementation();
    const journal = vi.spyOn(NotificationMailbox.prototype, "replacementFor");
    try {
      if (failure === "lookup failure") platform.current.mockRejectedValue(new Error("offline"));
      if (failure === "lookup timeout") platform.current.mockReturnValue(new Promise(() => {}));
      if (failure === "journal timeout") journal.mockReturnValue(new Promise(() => {}));
      const sw = r.make(platform.notifier);
      await sw.push(push);
      expect(platform.optionsShown).toMatchObject([{ tag: UPDATE_TAG, data: { url: requestUrl } }]);
      expect(platform.optionsShown[0]?.silent).not.toBe(true);
      expect(await r.mailbox.read({ account, device, job })).not.toHaveProperty("approvalNotified");
      if (read === undefined) throw new Error("missing notification lookup");
      platform.current.mockImplementation(read);
      journal.mockRestore();
      await sw.tick(account);
      expect(platform.optionsShown.at(-1)).toMatchObject({ data: { approvalFence: 1 } });
      expect(await r.mailbox.read({ account, device, job })).toMatchObject({
        approvalNotified: true,
      });
      await sw.push(push);
      expect(platform.listing().filter(({ tag }) => tag === jobTag(account, job))).toHaveLength(1);
      expect(platform.optionsShown.at(-1)).toMatchObject({
        tag: UPDATE_TAG,
        body: NOTICE_ASK,
      });
    } finally {
      journal.mockRestore();
    }
  },
);

test("R2 M1: an unknown list still caps job notices across a restart and a fence change", async () => {
  const r = await rig();
  const platform = notificationRig({ replaceByTag: false, refuseEarlyClose: true });
  const tag = jobTag(account, job);
  r.outcome({ job_id: job, state: "open", session_applied: false });
  await r.make(platform.notifier).push(push);
  r.outcome(wait);
  await r.make(platform.restart()).push(push);
  platform.current.mockRejectedValue(new Error("notification lookup unavailable"));
  expect(platform.listing().filter((notice) => notice.tag === tag)).toHaveLength(2);
  const next = { ...pending, approvalFence: 2 };
  r.shared.pendingApprovals.set(approvalKey(next), {
    author: device,
    originSeq: 2,
    createdAt: 100,
    record: next,
  });
  r.outcome({ ...wait, approval: { fence: 2, deadline } });
  const restarted = r.make(platform.restart());
  await restarted.push(push);
  expect(platform.optionsShown.at(-1)).toMatchObject({
    tag: UPDATE_TAG,
    body: NOTICE_ASK,
  });
  expect(platform.listing().filter((notice) => notice.tag === tag)).toHaveLength(2);
  expect(await r.mailbox.read({ account, device, job })).not.toHaveProperty("approvalNotified");
});

test("L59: an unavailable list uses the common notice even after the snapshot was initialized", async () => {
  const r = await rig();
  const platform = notificationRig();
  await platform.notifier.observeJob(jobTag(account, job), []);
  platform.current.mockRejectedValue(new Error("notification lookup unavailable"));
  await r.make(platform.restart()).push(push);
  expect(platform.optionsShown).toMatchObject([{ tag: UPDATE_TAG, body: NOTICE_ASK }]);
  expect(platform.optionsShown[0]?.silent).not.toBe(true);
  expect(await r.mailbox.read({ account, device, job })).not.toHaveProperty("approvalNotified");
});

test("L59: a pending OS display survives restart and blocks scoped display until it is observed", async () => {
  const r = await rig();
  const platform = notificationRig({ replaceByTag: false });
  const tag = jobTag(account, job);
  const held = crypto.randomUUID();
  await platform.notifier.observeJob(tag, []);
  expect(await platform.notifier.beginJobDisplay(tag, held)).toBe(true);
  const restarted = r.make(platform.restart());
  await restarted.push(push);
  expect(platform.optionsShown).toMatchObject([{ tag: UPDATE_TAG, data: { url: requestUrl } }]);
  expect(platform.optionsShown[0]?.silent).not.toBe(true);
  expect(await r.mailbox.read({ account, device, job })).not.toHaveProperty("approvalNotified");
  await platform.notifier.show(jobNotice(account, job, deadline, false), held);
  await restarted.tick(account);
  expect(platform.displayed.get(tag)?.data).toMatchObject({ approvalFence: 1 });
  expect(await r.mailbox.read({ account, device, job })).toMatchObject({ approvalNotified: true });
});

test("a pending scoped display leaves subsequent pushes free to request U", async () => {
  const r = await rig();
  r.outcome({ job_id: job, state: "open", session_applied: false });
  const { notifier, optionsShown } = notificationRig();
  const worker = r.make(notifier);
  const sent = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  vi.spyOn(notifier, "show").mockImplementationOnce(() => {
    sent.resolve();
    return held.promise;
  });

  const first = worker.push(push);
  await sent.promise;
  try {
    await worker.push(push);
    expect(optionsShown[0]).toMatchObject({
      tag: UPDATE_TAG,
      data: { reason: "prior-pending" },
    });
  } finally {
    held.reject(new Error("end held display"));
    await first;
  }
  expect(optionsShown).toHaveLength(2);
  const stamps = optionsShown.map((option) => {
    const data: unknown = option.data;
    return notificationStamp({ data, tag: UPDATE_TAG, close() {} });
  });
  expect(stamps.map((stamp) => [typeof stamp?.attempt, typeof stamp?.instance])).toEqual([
    ["string", "string"],
    ["string", "string"],
  ]);
  expect(stamps[0]?.instance).not.toBe(stamps[1]?.instance);
  expect(stamps[0]?.attempt).not.toBe(stamps[1]?.attempt);
  expect(stamps[0]?.attempt).not.toBe(stamps[0]?.instance);
});

test("L59: an unavailable list keeps the common notice audible even with a visible form", async () => {
  const r = await rig();
  const platform = notificationRig();
  platform.current.mockRejectedValue(new Error("lookup unavailable"));
  await r.make(platform.notifier, undefined, undefined, () => Promise.resolve(true)).push(push);
  expect(platform.optionsShown).toMatchObject([
    { tag: UPDATE_TAG, body: NOTICE_ASK, data: { url: requestUrl } },
  ]);
  expect(platform.optionsShown[0]?.silent).not.toBe(true);
});

test("gate L59: failed verification after closing another notice is audible as on base 18fc06c", async () => {
  const r = await rig();
  const platform = notificationRig({ replaceByTag: false });
  const sw = r.make(platform.notifier);
  await sw.tick(account);
  await platform.notifier.show(jobNotice(account, job, deadline, false), crypto.randomUUID());
  const before = platform.optionsShown.length;
  const listing = platform.current.getMockImplementation();
  if (listing === undefined) throw new Error("missing fixture lookup");
  platform.current
    .mockImplementationOnce(listing)
    .mockImplementationOnce(listing)
    .mockRejectedValueOnce(new Error("lookup failed after close"));
  await sw.push(push);
  expect(platform.sequence).toContain(`close ${jobTag(account, job)}`);
  expect(platform.optionsShown.slice(before)).toMatchObject([
    { tag: UPDATE_TAG, body: NOTICE_ASK, data: { url: requestUrl } },
  ]);
  expect(platform.optionsShown.at(-1)?.silent).toBeUndefined();
  expect(await r.mailbox.read({ account, device, job })).toHaveProperty("approvalNotified", true);
});

test.each(["failure", "timeout"])(
  "gate L59: early foreground fallback keeps the base 18fc06c sound on replacement lookup %s",
  async (reason) => {
    const r = await rig();
    const journal = vi.spyOn(NotificationMailbox.prototype, "replacementFor");
    if (reason === "failure") journal.mockRejectedValue(new Error("replacement lookup failed"));
    else journal.mockReturnValue(Promise.withResolvers<undefined>().promise);
    const outcome = Promise.withResolvers<JobOutcome>();
    r.inspect.mockReturnValueOnce(outcome.promise);
    const settled = vi.fn<() => void>();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const pushed = r
        .make(undefined, undefined, undefined, () => Promise.resolve(true))
        .push(push)
        .then(settled);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(
        () => {
          expect(r.show).toHaveBeenCalledOnce();
        },
        { timeout: 300 },
      );
      const earlyReads = journal.mock.calls.length;
      outcome.resolve(wait);
      await vi.waitFor(() => {
        expect(settled).toHaveBeenCalledOnce();
      });
      await pushed;
      expect(r.show).toHaveBeenCalledOnce();
      expect(r.show.mock.lastCall?.[0].options).toMatchObject({
        tag: UPDATE_TAG,
        body: NOTICE_SHARED_JOB,
        data: { url: requestUrl },
      });
      expect(r.show.mock.lastCall?.[0].options.silent).toBeUndefined();
      expect(earlyReads).toBe(1);
      // The later read prunes stale fences. Presentation reuses the original common attempt.
      expect(journal).toHaveBeenCalledTimes(2);
    } finally {
      outcome.resolve(wait);
      vi.useRealTimers();
      journal.mockRestore();
    }
  },
);

test.each(["available", "unavailable"])(
  "gate L59: a foreground push says that the request expired and leads to home (%s list)",
  async (lookup) => {
    const r = await rig();
    const platform = notificationRig();
    const listing = platform.current.getMockImplementation();
    if (listing === undefined) throw new Error("missing fixture lookup");
    platform.current.mockImplementationOnce((filter) => {
      r.time(deadline);
      return lookup === "available"
        ? listing(filter)
        : Promise.reject(new Error("lookup unavailable"));
    });
    await r.make(platform.notifier, undefined, undefined, () => Promise.resolve(true)).push(push);
    expect(platform.optionsShown).toMatchObject([
      { tag: UPDATE_TAG, body: JOB_NOTICES.expired, silent: true },
    ]);
    expect(platform.optionsShown[0]?.data).not.toHaveProperty("url");
    expect(await r.mailbox.read({ account, device, job })).toBeUndefined();
  },
);

test("gate evidence: a same-fence notice permits silence and repairs the missing I3c flag", async () => {
  const r = await rig();
  const platform = notificationRig();
  await r.mailbox.project(account, device, wait, pending, undefined, stop);
  expect(await r.mailbox.read({ account, device, job })).not.toHaveProperty("approvalNotified");
  const spec = jobNotice(account, job, deadline, true);
  spec.options.data = { approvalFence: 1 };
  await platform.notifier.show(spec, crypto.randomUUID());
  await r.make(platform.notifier).push(push);
  expect(platform.optionsShown.slice(1)).toMatchObject([
    { tag: UPDATE_TAG, body: NOTICE_ASK, silent: true },
  ]);
  expect(await r.mailbox.read({ account, device, job })).toHaveProperty("approvalNotified", true);
});

test("R2 L1: an approval survives cleanup when neither fallback display succeeded", async () => {
  const r = await rig();
  const platform = notificationRig();
  const show = vi
    .spyOn(platform.notifier, "show")
    .mockRejectedValueOnce(new Error("general failed"))
    .mockRejectedValueOnce(new Error("quiet failed"))
    .mockRejectedValueOnce(new Error("quiet failed"))
    .mockRejectedValueOnce(new Error("quiet failed"));
  const response = Promise.withResolvers<JobOutcome>();
  r.inspect.mockReturnValueOnce(response.promise);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const handling = r.make(platform.notifier).push(push);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => {
      expect(show).toHaveBeenCalledTimes(4);
    });
    response.resolve(wait);
    await handling;
    expect(platform.optionsShown).toMatchObject([{ data: { approvalFence: 1 } }]);
    await vi.advanceTimersByTimeAsync(31_000);
    await platform.notifier.collect();
    expect(platform.listing().map((notice) => notificationStamp(notice)?.fence)).toEqual([1]);
  } finally {
    vi.useRealTimers();
  }
});

test("R2 L2: a locked delivery preserves the approval when an unrelated generic is newer", async () => {
  const r = await rig();
  const platform = notificationRig({ replaceByTag: false });
  const tag = jobTag(account, job);
  const sw = r.make(platform.notifier);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const release = Promise.withResolvers<void>();
  try {
    await sw.tick(account);
    const approval = platform.listing()[0];
    await vi.advanceTimersByTimeAsync(1);
    await platform.notifier.show(jobNotice(account, job, deadline, false));
    const locked = r.locks.request(tag, { ifAvailable: true }, () => release.promise);
    const delivery = sw.push(push);
    await vi.advanceTimersByTimeAsync(300);
    await delivery;
    release.resolve();
    await locked;
    expect(platform.listing().filter((notice) => notice.tag === tag)).toEqual([approval]);
    expect(await new NotificationMailbox(r.db).replacementFor({ account, job })).toBeUndefined();
  } finally {
    release.resolve();
    vi.useRealTimers();
  }
});

test("G1: a verified cleanup persists the remaining approval across a restart", async () => {
  const r = await rig();
  const platform = notificationRig({ replaceByTag: false, refuseEarlyClose: true });
  const tag = jobTag(account, job);
  const sw = r.make(platform.notifier);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    r.outcome({ job_id: job, state: "open", session_applied: false });
    await sw.push(push);
    r.outcome(wait);
    await sw.push(push);
    expect(platform.listing()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(31_001);
    await platform.notifier.collect();
    const approval = platform.listing().map((notice) => notificationStamp(notice));
    expect(approval).toMatchObject([{ fence: 1 }]);
    expect(await platform.restart().knownJobInstances(tag)).toEqual([approval[0]?.instance]);
    const next = { ...pending, approvalFence: 2 };
    r.shared.pendingApprovals.set(approvalKey(next), {
      author: device,
      originSeq: 2,
      createdAt: 100,
      record: next,
    });
    r.outcome({ ...wait, approval: { fence: 2, deadline } });
    const lookup = platform.current.getMockImplementation();
    if (lookup === undefined) throw new Error("missing notification lookup");
    platform.current.mockRejectedValue(new Error("lookup unavailable"));
    const restarted = r.make(platform.restart());
    await restarted.push(push);
    expect(await r.mailbox.read({ account, device, job })).not.toHaveProperty("approvalNotified");
    platform.current.mockImplementation(lookup);
    await restarted.tick(account);
    expect(platform.displayed.get(tag)?.data).toMatchObject({ approvalFence: 2 });
  } finally {
    vi.useRealTimers();
  }
});

test("G2: a worker with no snapshot cannot add a third notice during an upgrade", async () => {
  const r = await rig();
  const platform = notificationRig({ replaceByTag: false, refuseEarlyClose: true });
  const tag = jobTag(account, job);
  await platform.notifier.show({
    title: "Rime",
    options: { tag, data: { approvalFence: 1 } },
  });
  await platform.notifier.show({
    title: "Rime",
    options: { tag: `${tag}:temporary`, body: NOTICE_SHARED_JOB },
  });
  const next = { ...pending, approvalFence: 2 };
  r.shared.pendingApprovals.set(approvalKey(next), {
    author: device,
    originSeq: 2,
    createdAt: 100,
    record: next,
  });
  r.outcome({ ...wait, approval: { fence: 2, deadline } });
  platform.current.mockRejectedValue(new Error("lookup unavailable"));
  const sw = r.make(platform.restart());
  await sw.push(push);
  expect(platform.listing().filter((notice) => notice.tag.startsWith(tag))).toHaveLength(2);
  expect(await r.mailbox.read({ account, device, job })).not.toHaveProperty("approvalNotified");
});

test("G3: dismissing the first generic does not suppress the first approval", async () => {
  const r = await rig();
  const platform = notificationRig();
  const outcome = Promise.withResolvers<JobOutcome>();
  r.inspect.mockReturnValueOnce(outcome.promise);
  const tag = jobTag(account, job);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const handling = r.make(platform.notifier).push(push);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => {
      expect(platform.displayed.has(tag)).toBe(true);
    });
    platform.displayed.get(tag)?.close();
    outcome.resolve(wait);
    await handling;
    expect(platform.displayed.get(tag)?.data).toMatchObject({ approvalFence: 1 });
    expect(await r.mailbox.read({ account, device, job })).toMatchObject({
      approvalNotified: true,
    });
  } finally {
    vi.useRealTimers();
  }
});

test("I3d rollback: fixed lookup delays leave one or two visible notices", async () => {
  const r = await rig();
  const { notifier, current, displayed, listing } = notificationRig();
  const sw = r.make(notifier);
  await sw.tick(account);
  const approval = displayed.get(jobTag(account, job));
  const delays = [120, 120, 160];
  let lookups = 0;
  current.mockImplementation(async () => {
    const delay = delays[lookups++] ?? 0;
    if (delay > 0)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay);
      });
    return listing();
  });
  const commonWork: Promise<void>[] = [];
  const show = notifier.show;
  vi.spyOn(notifier, "show").mockImplementation(async (spec, instance) => {
    if (spec.options.tag !== UPDATE_TAG) return show(spec, instance);
    const operation = new Promise<void>((resolve) => {
      setTimeout(resolve, 150);
    }).then(() => show(spec, instance));
    commonWork.push(operation);
    await operation;
  });
  r.outcome({ job_id: job, state: "open", session_applied: false });
  await sw.push(push);
  const visibleAtPushEnd = listing();
  expect(visibleAtPushEnd.filter((notice) => notice !== approval).length).toBeGreaterThanOrEqual(1);
  expect(visibleAtPushEnd.length).toBeLessThanOrEqual(2);
  await Promise.all(commonWork);
  expect(listing().length).toBeLessThanOrEqual(2);
});

test("I3d rollback: a pending common notice during recheck leaves one or two visible notices", async () => {
  const r = await rig();
  const tag = jobTag(account, job);
  const { notifier, current, displayed, listing } = notificationRig();
  const sw = r.make(notifier);
  await sw.tick(account);
  const approval = displayed.get(tag);
  current.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 160);
    });
    return listing();
  });
  const commonStarted = Promise.withResolvers<void>();
  const commonWork: Promise<void>[] = [];
  const show = notifier.show;
  // oxlint-disable-next-line typescript/unbound-method -- call below preserves the mailbox that owns the observation
  const save = NotificationMailbox.prototype.replace;
  const replace = vi.spyOn(NotificationMailbox.prototype, "replace");
  replace.mockImplementationOnce(async function (this: NotificationMailbox, ...args) {
    const saved = await save.call(this, ...args);
    current.mockImplementationOnce(async () => {
      if (displayed.get(tag) === approval) await commonStarted.promise;
      return listing();
    });
    return saved;
  });
  vi.spyOn(notifier, "show").mockImplementation(async (spec, instance) => {
    if (spec.options.tag !== UPDATE_TAG) return show(spec, instance);
    commonStarted.resolve();
    const operation = new Promise<void>((resolve) => {
      setTimeout(resolve, 150);
    }).then(() => show(spec, instance));
    commonWork.push(operation);
    await operation;
  });
  try {
    r.outcome({ job_id: job, state: "open", session_applied: false });
    await sw.push(push);
    const visibleAtPushEnd = listing();
    expect(visibleAtPushEnd.filter((notice) => notice !== approval).length).toBeGreaterThanOrEqual(
      1,
    );
    expect(visibleAtPushEnd.length).toBeLessThanOrEqual(2);
    await Promise.all(commonWork);
    expect(listing().length).toBeLessThanOrEqual(2);
  } finally {
    commonStarted.resolve();
    replace.mockRestore();
  }
});

test("G4: a push retries when the first two OS displays fail", async () => {
  const r = await rig();
  const platform = notificationRig();
  const show = vi
    .spyOn(platform.notifier, "show")
    .mockRejectedValueOnce(new Error("show failed"))
    .mockRejectedValueOnce(new Error("show failed again"));
  r.outcome({ job_id: job, state: "open", session_applied: false });
  await r.make(platform.notifier).push(push);
  expect(show).toHaveBeenCalledTimes(3);
  expect(platform.optionsShown).toHaveLength(1);
});

test("G4: the worker records a push with no successful OS display", async () => {
  const r = await rig();
  const diagnostic =
    vi.fn<NonNullable<ConstructorParameters<typeof SharedWorker>[0]["diagnostic"]>>();
  r.show.mockRejectedValue(new Error("OS refused every display"));
  r.outcome({ job_id: job, state: "open", session_applied: false });
  await r.make(undefined, undefined, diagnostic).push(push);
  expect(r.show).toHaveBeenCalledTimes(4);
  const unshown = diagnostic.mock.calls.filter(([event]) => event === "notice-push-unshown");
  expect(unshown).toHaveLength(1);
  expect(unshown[0]?.[2]).toEqual(
    diagnostic.mock.calls.find(([event]) => event === "push-received")?.[2],
  );
});

test("G4: a held scoped display does not block either push from displaying", async () => {
  const r = await rig();
  const platform = notificationRig();
  const settle = Promise.withResolvers<void>();
  const show = vi.spyOn(platform.notifier, "show").mockReturnValueOnce(settle.promise);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const sw = r.make(platform.notifier);
    const first = sw.push(push);
    await vi.waitFor(() => {
      expect(show).toHaveBeenCalledOnce();
    });
    const second = sw.push(push);
    await vi.advanceTimersByTimeAsync(5999);
    const successes = platform.optionsShown.length;
    settle.resolve();
    await Promise.all([first, second]);
    expect(successes).toBe(2);
  } finally {
    settle.resolve();
    vi.useRealTimers();
  }
});

test("R2: a failed final notification still tries a visible general notice in the same push", async () => {
  const r = await rig();
  r.show.mockRejectedValueOnce(new TypeError("temporarily unavailable"));
  await r.make().push(push);
  expect(r.show.mock.calls.map(([spec]) => spec.options.body)).toEqual([
    "04040404…040404 · 接続の承認が必要です",
    NOTICE_ASK,
  ]);
});

test("R2: a closed-page device recovers a missed approval display and displays a later fence", async () => {
  const r = await rig();
  const platform = notificationRig({ replaceByTag: false });
  const old = r.make(platform.notifier);
  // Simulate defer being committed and the originating SW stopping before projection or display.
  expect(await r.mailbox.read({ account, device, job })).toBeUndefined();
  const sw = r.make(platform.notifier);
  await sw.push(push);
  expect(platform.listing().map((notice) => notificationStamp(notice))).toMatchObject([
    { fence: 1 },
  ]);
  const newer = { ...pending, approvalFence: 2 };
  r.shared.pendingApprovals.set(approvalKey(newer), {
    author: device,
    originSeq: 2,
    createdAt: 100,
    record: newer,
  });
  r.outcome({ ...wait, approval: { fence: 2, deadline: deadline + 30 } });
  await old.push(push);
  expect(platform.listing().map((notice) => notificationStamp(notice))).toMatchObject([
    { fence: 2 },
  ]);
  expect(platform.sequence).toEqual([
    `show ${jobTag(account, job)}`,
    `close ${jobTag(account, job)}`,
    `show ${jobTag(account, job)}`,
  ]);
});

test.each([false, true])(
  "G2: a recreated SW restores only a still-visible replacement (dismissed: %s)",
  async (dismissed) => {
    const r = await rig();
    const tag = jobTag(account, job);
    const { notifier, displayed, shown } = notificationRig();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const sw = r.make(notifier);
      await sw.tick(account);
      expect(displayed.get(tag)).toMatchObject({ tag, data: { approvalFence: 1 } });
      const release = Promise.withResolvers<void>();
      const locked = r.locks.request(
        jobLockName(account, job),
        { ifAvailable: true },
        () => release.promise,
      );
      const delivery = sw.push(push);
      await vi.waitFor(() => {
        expect(shown).toHaveLength(2);
      });
      await vi.advanceTimersByTimeAsync(300);
      await delivery;
      await sw.tick(account);
      expect(r.inspect).toHaveBeenCalledOnce();
      expect(shown).toHaveLength(2);
      expect(displayed.get(tag)?.data).not.toHaveProperty("approvalFence");
      const entries = new NotificationMailbox(r.db);
      const instanceId: unknown = expect.any(String);
      const expiry: unknown = expect.any(Number);
      expect(await entries.replacementFor({ account, job })).toEqual({
        device,
        revision: 0,
        original: instanceId,
        instance: instanceId,
        fence: 1,
        expiresAt: expiry,
      });

      release.resolve();
      await locked;
      if (dismissed) displayed.get(tag)?.close();
      await vi.advanceTimersByTimeAsync(31_000);
      await notifier.collect();
      const restarted = r.make(notifier);
      await restarted.tick(account);
      await restarted.resume(account, job);
      expect(shown).toHaveLength(dismissed ? 2 : 3);
      expect(await entries.replacementFor({ account, job })).toBeUndefined();
      expect(displayed.size).toBe(dismissed ? 0 : 1);
      const approvalNotice: unknown = expect.objectContaining({ approvalFence: 1 });
      expect(displayed.get(tag)?.data ?? null).toEqual(dismissed ? null : approvalNotice);
      await vi.advanceTimersByTimeAsync(31_000);
      await notifier.collect();
      expect(displayed.size).toBe(dismissed ? 0 : 1);
      expect(await r.mailbox.read({ account, device, job })).toMatchObject({ phase: "ready" });
      displayed.get(tag)?.close();
      await restarted.resume(account, job);
      expect(shown).toHaveLength(dismissed ? 2 : 3);
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each(["dismissed", "unknown"])(
  "I3d G2: rechecks the approval after the journal write (%s)",
  async (visibility) => {
    const r = await rig();
    const tag = jobTag(account, job);
    const { notifier, current, displayed, optionsShown, restart } = notificationRig();
    const sw = r.make(notifier);
    await sw.tick(account);
    expect(await r.mailbox.read({ account, device, job })).toMatchObject({
      approvalNotified: true,
    });
    const entries = new NotificationMailbox(r.db);
    // oxlint-disable-next-line typescript/unbound-method -- call below uses the worker mailbox that issued the observation token
    const save = NotificationMailbox.prototype.replace;
    const afterWrite = Promise.withResolvers<{ saved: boolean; remaining: number }>();
    const approval = displayed.get(tag);
    const replace = vi.spyOn(NotificationMailbox.prototype, "replace");
    replace.mockImplementationOnce(async function (this: NotificationMailbox, ...args) {
      const saved = await save.call(this, ...args);
      if (visibility === "dismissed") approval?.close();
      else current.mockRejectedValueOnce(new Error("visibility after writing journal"));
      afterWrite.resolve({ saved, remaining: displayed.size });
      return saved;
    });
    try {
      r.outcome({ job_id: job, state: "open", session_applied: false });
      await sw.push(push);
      expect(replace).toHaveBeenCalledOnce();
      expect(await afterWrite.promise).toEqual({
        saved: true,
        remaining: visibility === "dismissed" ? 0 : 1,
      });
      expect(optionsShown).toHaveLength(2);
      expect(optionsShown.at(-1)).toMatchObject(
        visibility === "dismissed"
          ? { tag, body: NOTICE_SHARED_JOB }
          : {
              tag: UPDATE_TAG,
              body: NOTICE_SHARED_JOB,
              navigate: `https://rime.example/${requestUrl.replace("/confirm?", "#approve&")}`,
            },
      );
      expect(displayed.get(tag) === approval).toBe(visibility === "unknown");
      expect((await entries.replacementFor({ account, job })) !== undefined).toBe(
        visibility === "unknown",
      );
      r.outcome(wait);
      await r.make(restart()).tick(account);
      expect(optionsShown).toHaveLength(2);
      expect(await entries.replacementFor({ account, job })).toBeUndefined();
    } finally {
      replace.mockRestore();
    }
  },
);

test.each(["timeout", "error", "throw"])(
  "G2: an unknown lookup (%s) leaves the approval in place and coalesces temporary notices",
  async (failure) => {
    const r = await rig();
    const tag = jobTag(account, job);
    const { notifier, displayed, current, optionsShown } = notificationRig();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const sw = r.make(notifier);
      await sw.tick(account);
      const approval = displayed.get(tag);
      const deliverWithUnknownLookup = async () => {
        const notices = optionsShown.length;
        if (failure === "timeout") current.mockReturnValueOnce(Promise.withResolvers<[]>().promise);
        else if (failure === "error") current.mockRejectedValueOnce(new Error("lookup failed"));
        else
          current.mockImplementationOnce(() => {
            throw new Error("lookup failed");
          });
        const delivery = sw.push(push);
        await vi.waitFor(() => {
          expect(optionsShown).toHaveLength(notices + 1);
        });
        await delivery;
        expect(displayed.get(tag)).toBe(approval);
        expect(displayed.size).toBe(2);
      };
      await deliverWithUnknownLookup();
      await deliverWithUnknownLookup();
      await vi.advanceTimersByTimeAsync(31_000);
      await notifier.collect();
      expect(displayed.size).toBe(1);
      expect(displayed.get(tag)).toBe(approval);
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each(["read error", "read timeout", "write error", "write timeout"])(
  "t105: a notification journal %s still delivers one temporary notice and runs the job",
  async (failure) => {
    const r = await rig();
    const tag = jobTag(account, job);
    const { notifier, displayed, optionsShown } = notificationRig();
    const diagnostic =
      vi.fn<NonNullable<ConstructorParameters<typeof SharedWorker>[0]["diagnostic"]>>();
    const sw = r.make(notifier, undefined, diagnostic);
    await sw.tick(account);
    const approval = displayed.get(tag);
    r.outcome({ job_id: job, state: "open", session_applied: false });
    const read = vi.spyOn(NotificationMailbox.prototype, "replacementFor");
    const write = vi.spyOn(NotificationMailbox.prototype, "replace");
    const receivedSignals: (AbortSignal | undefined)[] = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      if (failure === "read error") read.mockRejectedValue(new Error("reading journal"));
      if (failure === "read timeout")
        read.mockImplementation((_job, signal) => {
          receivedSignals.push(signal);
          return Promise.withResolvers<undefined>().promise;
        });
      if (failure === "write error") write.mockRejectedValue(new Error("writing journal"));
      if (failure === "write timeout")
        write.mockImplementation((_job, _entry, signal) => {
          receivedSignals.push(signal);
          return Promise.withResolvers<boolean>().promise;
        });

      const deliver = async (count: number) => {
        const delivery = sw.push(push);
        await vi.waitFor(() => {
          expect(r.run).toHaveBeenCalledTimes(count);
          expect(optionsShown).toHaveLength(count + 1);
        }, 500);
        await delivery;
        expect(optionsShown.at(-1)).toMatchObject({
          body: NOTICE_SHARED_JOB,
          tag: UPDATE_TAG,
          navigate: `https://rime.example/${requestUrl.replace("/confirm?", "#approve&")}`,
        });
        expect(displayed.get(tag)).toBe(approval);
        expect(displayed.size).toBe(2);
      };
      await deliver(1);
      await deliver(2);
      const attempts = diagnostic.mock.calls
        .filter(([event]) => event === "push-received")
        .map(([, , details]) => details);
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).not.toEqual(attempts[1]);
      expect(diagnostic).toHaveBeenCalledWith(
        failure.endsWith("timeout") ? "notice-storage-timeout" : "notice-storage-failed",
        job,
        attempts[0],
      );
      const instance: unknown = expect.any(String);
      expect(diagnostic).toHaveBeenCalledWith("notice-temporary", job, { attempt: instance });
      expect(receivedSignals.map((signal) => signal?.aborted)).toEqual(
        failure.endsWith("timeout") ? [true, true] : [],
      );
      vi.setSystemTime(Date.now() + 31_000);
      await notifier.collect();
      expect([...displayed.values()]).toEqual([approval]);
    } finally {
      read.mockRestore();
      write.mockRestore();
      vi.useRealTimers();
    }
  },
);

test("t105: a stalled read after display cannot delay a delivered job", async () => {
  const r = await rig();
  const { notifier } = notificationRig();
  const sw = r.make(notifier);
  await sw.tick(account);
  r.outcome({ job_id: job, state: "open", session_applied: false });
  const received = Promise.withResolvers<AbortSignal | undefined>();
  const journal = new NotificationMailbox(r.db);
  const originalRead = journal.replacementFor.bind(journal);
  const read = vi
    .spyOn(NotificationMailbox.prototype, "replacementFor")
    .mockImplementationOnce(originalRead)
    .mockImplementationOnce((_ids, signal) => {
      received.resolve(signal);
      return Promise.withResolvers<undefined>().promise;
    });
  const cleanup: Promise<void>[] = [];
  try {
    await sw.push(push, (operation) => {
      cleanup.push(operation);
    });
    expect(r.run).toHaveBeenCalledOnce();
    expect(cleanup).toHaveLength(1);
    const signal = await received.promise;
    await Promise.all(cleanup);
    expect(signal?.aborted).toBe(true);
  } finally {
    read.mockRestore();
  }
});

test("t105: a failed notification journal read cannot block a submitted approval", async () => {
  const r = await rig();
  const sw = r.make();
  await sw.tick(account);
  const row = await r.mailbox.read({ account, device, job });
  if (row === undefined) throw new Error("missing projected form");
  await r.mailbox.submit(row, { action: "deny" }, 100);
  const read = vi
    .spyOn(NotificationMailbox.prototype, "replacementFor")
    .mockRejectedValueOnce(new Error("reading journal"));
  try {
    await sw.resume(account, job);
    expect(r.written).toHaveBeenCalledOnce();
    expect(r.run).toHaveBeenCalledOnce();
  } finally {
    read.mockRestore();
  }
});

test("t105: a terminal outcome during replacement display reserves the late generic notice", async () => {
  const r = await rig();
  const { notifier, displayed } = notificationRig();
  const sw = r.make(notifier);
  const show = notifier.show;
  const operations: Promise<void>[] = [];
  await sw.tick(account);
  r.outcome({ job_id: job, state: "open", session_applied: false });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.spyOn(notifier, "show").mockImplementationOnce(async (spec, instance) => {
      r.outcome({ job_id: job, state: "closed", session_applied: false });
      await sw.resume(account, job);
      vi.setSystemTime(Date.now() + 1);
      await show(spec, instance);
    });
    await sw.push(push, (operation) => {
      operations.push(operation);
    });
    await Promise.all(operations);
    expect(displayed.get(jobTag(account, job))?.data).not.toHaveProperty("approvalFence");
    vi.setSystemTime(Date.now() + 31_000);
    await notifier.collect();
    expect(displayed.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

/* oxlint-disable vitest/no-conditional-expect -- assert terminal cleanup and waiting restoration at their own synchronization points */
test.each([true, false])(
  "I3d N2: a failed read after display leaves cleanup recoverable (terminal: %s)",
  async (terminal) => {
    const r = await rig();
    const tag = jobTag(account, job);
    const ids = { account, job };
    const { notifier, displayed, optionsShown, restart } = notificationRig();
    const sw = r.make(notifier);
    const entries = new NotificationMailbox(r.db);
    const show = notifier.show;
    const clock = Promise.withResolvers<boolean>();
    const release = Promise.withResolvers<void>();
    let locked: Promise<void> | undefined;
    const operations: Promise<void>[] = [];
    const read = vi.spyOn(NotificationMailbox.prototype, "replacementFor");
    await sw.tick(account);
    r.outcome({ job_id: job, state: "open", session_applied: false });
    r.syncClock.mockReturnValueOnce(clock.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      vi.spyOn(notifier, "show").mockImplementationOnce(async (spec, instance) => {
        expect((await entries.replacementFor(ids))?.instance).toBe(instance);
        if (terminal) {
          r.outcome({ job_id: job, state: "closed", session_applied: false });
          await sw.resume(account, job);
          expect(await entries.cleanups()).toHaveLength(1);
          await sw.cleanup();
          expect(await entries.cleanups()).toEqual([]);
          expect(await r.mailbox.read({ ...ids, device })).toBeUndefined();
          r.shared.pendingApprovals.clear();
        }
        locked = r.locks.request(jobLockName(account, job), { ifAvailable: true }, async (lock) => {
          expect(lock).not.toBeNull();
          await release.promise;
        });
        expect(r.locks.free).toBe(false);
        vi.setSystemTime(Date.now() + 1);
        await show(spec, instance);
        read.mockRejectedValueOnce(new Error("reading journal after display"));
        clock.resolve(true);
      });
      const pushed = sw.push(push, (operation) => {
        operations.push(operation);
      });
      await vi.advanceTimersByTimeAsync(5000);
      // The job lock stays taken: the push gives up after its short retries.
      const finished = vi.fn<() => void>();
      void pushed.then(finished);
      await vi.waitFor(() => {
        expect(finished).toHaveBeenCalledOnce();
      });
      await Promise.all(operations);
      expect(operations).toHaveLength(1);
      expect(optionsShown).toHaveLength(2);
      expect(displayed.get(tag)?.data).not.toHaveProperty("approvalFence");
      expect(r.inspect).toHaveBeenCalledTimes(terminal ? 2 : 1);
      expect(r.run).not.toHaveBeenCalled();
      release.resolve();
      await locked;

      vi.setSystemTime(Date.now() + 31_000);
      const freshNotifier = restart();
      const freshWorker = r.make(freshNotifier);
      if (terminal) await freshWorker.tick(account);
      read.mockRejectedValueOnce(new Error("reading journal during the first sweep"));
      await freshWorker.cleanup();
      await freshNotifier.collect();
      expect(displayed.size).toBe(1);
      await freshWorker.cleanup();
      await freshNotifier.collect();
      expect(displayed.size).toBe(terminal ? 0 : 1);
      if (!terminal) {
        r.outcome(wait);
        await freshWorker.tick(account);
        expect(displayed.get(tag)?.data).toMatchObject({ approvalFence: 1 });
      }
      expect(await entries.cleanups()).toEqual([]);
      expect(await entries.replacementFor(ids)).toBeUndefined();
    } finally {
      clock.resolve(true);
      release.resolve();
      await locked;
      read.mockRestore();
      vi.useRealTimers();
    }
  },
);
/* oxlint-enable vitest/no-conditional-expect */

test("I3d rework: cleanup preserves the approval restored while reading a replacement", async () => {
  const r = await rig();
  const ids = { account, job };
  const tag = jobTag(account, job);
  const { notifier, displayed } = notificationRig({ closeByTag: true });
  const sw = r.make(notifier);
  const entries = new NotificationMailbox(r.db);
  const readReplacement = entries.replacementFor.bind(entries);
  const readStarted = Promise.withResolvers<void>();
  const finishRead = Promise.withResolvers<void>();
  const cleanupWork: Promise<void>[] = [];
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const read = vi.spyOn(NotificationMailbox.prototype, "replacementFor");
  try {
    await sw.tick(account);
    const original = displayed.get(tag);
    r.outcome({ job_id: job, state: "open", session_applied: false });
    await sw.push(push, (work) => {
      cleanupWork.push(work);
    });
    await Promise.all(cleanupWork);
    const generic = displayed.get(tag);
    expect(generic?.data).toMatchObject({ approvalReplacement: true });
    expect((await readReplacement(ids))?.instance).toBe(
      generic === undefined ? undefined : notificationStamp(generic)?.instance,
    );

    vi.setSystemTime(Date.now() + 31_000);
    read.mockImplementationOnce(async (key, signal) => {
      readStarted.resolve();
      await finishRead.promise;
      return readReplacement(key, signal);
    });
    const cleaning = sw.cleanup();
    await readStarted.promise;
    r.outcome(wait);
    await sw.tick(account);
    const restored = displayed.get(tag);
    expect(restored).not.toBe(original);
    expect(restored?.data).toMatchObject({ approvalFence: 1 });
    expect(await readReplacement(ids)).toBeUndefined();

    finishRead.resolve();
    await cleaning;
    await notifier.collect();
    await sw.tick(account);
    expect(displayed.get(tag)).toBe(restored);
  } finally {
    finishRead.resolve();
    read.mockRestore();
    vi.useRealTimers();
  }
});

test.each(["delivery", "terminal cleanup"] as const)(
  "%s leaves an approval that replaced the instance in a snapshot",
  async (route) => {
    const r = await rig();
    const platform = notificationRig({ closeByTag: true });
    const { notifier, current, displayed } = platform;
    const tag = jobTag(account, job);
    await notifier.show(jobNotice(account, job, deadline, false), "old");
    if (route === "terminal cleanup") {
      await rawCommit(r.db, [STORES.approvalMailbox], (tx) => {
        recordCleanup(tx, { account, job }, 1);
      });
    }
    const approval = jobNotice(account, job, deadline, true);
    approval.options.data = { approvalFence: 2 };
    const list = current.getMockImplementation();
    if (list === undefined) throw new Error("missing notification rig");
    current.mockImplementationOnce(async (filter) => {
      const snapshot = await list(filter);
      await notifier.show(approval, "new");
      return snapshot;
    });
    r.outcome({ job_id: job, state: "open", session_applied: false });
    const sw = r.make(notifier);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 31_000);
      if (route === "delivery") await sw.push(push);
      else await sw.cleanup();
      expect(displayed.get(tag)?.data).toMatchObject({ instance: "new", approvalFence: 2 });
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each(["time", "fence"])(
  "t105: cleanup leaves the notification with a newer %s",
  async (guard) => {
    const r = await rig();
    const { notifier, displayed } = notificationRig();
    const tag = jobTag(account, job);
    const older = jobNotice(account, job, deadline, false);
    older.options.tag = `${tag}:temporary`;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await notifier.show(older);
      await rawCommit(r.db, [STORES.approvalMailbox], (tx) => {
        recordCleanup(tx, { account, job }, 1);
      });
      if (guard === "time") vi.setSystemTime(Date.now() + 1);
      const newer = jobNotice(account, job, deadline, true);
      newer.options.data = { approvalFence: guard === "fence" ? 2 : 1 };
      await notifier.show(newer);
      const approval = displayed.get(tag);
      vi.setSystemTime(Date.now() + 31_000);
      await r.make(notifier).cleanup();
      expect(await new NotificationMailbox(r.db).cleanups()).toEqual([]);
      expect([...displayed.values()]).toEqual([approval]);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("t105: a verified new fence drops the old replacement even when display fails", async () => {
  const r = await rig();
  const next = { ...pending, approvalFence: 2 };
  r.shared.pendingApprovals.set(approvalKey(next), {
    author: device,
    originSeq: 2,
    createdAt: 100,
    record: next,
  });
  r.outcome({ ...wait, approval: { fence: 2, deadline } });
  const entries = new NotificationMailbox(r.db);
  await rawPut(r.db, STORES.approvalMailbox, ["approval-notification-replacement", account, job], {
    original: "old",
    instance: "replacement",
    fence: 1,
    expiresAt: Date.now() + 10_000,
  });
  r.show.mockRejectedValueOnce(new Error("show failed"));
  const any = Object.getOwnPropertyDescriptor(AbortSignal, "any");
  Reflect.deleteProperty(AbortSignal, "any");
  try {
    await r.make().resume(account, job);
  } finally {
    if (any !== undefined) Object.defineProperty(AbortSignal, "any", any);
  }
  expect(await r.mailbox.read({ account, device, job })).toMatchObject({
    fence: 2,
    phase: "ready",
  });
  expect(await entries.replacementFor({ account, job })).toBeUndefined();
});

test("t105: delivery displays the generic notice without Promise.withResolvers", async () => {
  const r = await rig();
  r.outcome({ job_id: job, state: "open", session_applied: false });
  // Exercise the delivery timers separately from the existing job tenure and DB helpers.
  const read = vi.spyOn(NotificationMailbox.prototype, "replacementFor").mockResolvedValueOnce({
    original: "old",
    instance: "replacement",
    fence: 1,
    expiresAt: Date.now() + 1000,
  });
  const withResolvers = Object.getOwnPropertyDescriptor(Promise, "withResolvers");
  const restore = () => {
    if (withResolvers !== undefined) Object.defineProperty(Promise, "withResolvers", withResolvers);
  };
  r.syncClock.mockImplementationOnce(() => {
    restore();
    return Promise.resolve(true);
  });
  Reflect.deleteProperty(Promise, "withResolvers");
  try {
    await r.make().push(push);
  } finally {
    restore();
    read.mockRestore();
  }
  expect(r.show.mock.lastCall?.[0].options).toMatchObject({
    body: NOTICE_SHARED_JOB,
    tag: jobTag(account, job),
  });
  expect(r.run).toHaveBeenCalledOnce();
});

test.each([false, true])(
  "N2: terminal cleanup after lock release does no job work (restart: %s)",
  async (restart) => {
    const r = await rig();
    const { notifier, displayed, current, shown } = notificationRig();
    const sw = r.make(notifier);
    const tag = jobTag(account, job);
    await sw.tick(account);
    const old = displayed.get(tag);
    if (old === undefined) throw new Error("missing approval");
    const close = vi.spyOn(old, "close").mockImplementation(() => {
      expect(r.locks.free).toBe(true);
      displayed.delete(tag);
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 31_000);
      const listing = Promise.withResolvers<readonly (typeof old)[]>();
      current.mockReturnValue(listing.promise);
      r.outcome({ job_id: job, state: "closed", session_applied: false });
      await sw.tick(account);
      expect(r.locks.free).toBe(true);
      expect(await r.mailbox.read({ account, device, job })).toBeUndefined();
      expect(close).not.toHaveBeenCalled();
      const cleaning = sw.cleanup();
      if (restart) {
        // The first OS lookup returns too late. A fresh worker uses the same DB.
        await cleaning;
      }
      expect(close).not.toHaveBeenCalled();
      listing.resolve([old]);
      await (restart ? r.make(notifier).cleanup() : cleaning);
      expect(close).toHaveBeenCalledOnce();
      expect(r.inspect).toHaveBeenCalledTimes(2);
      expect(r.run).not.toHaveBeenCalled();
      expect(r.changed).toHaveBeenCalledTimes(2);
      expect(r.written).not.toHaveBeenCalled();
      expect(shown).toHaveLength(1);
      expect(await r.mailbox.read({ account, device, job })).toBeUndefined();
      expect(displayed.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("N2: terminal cleanup closes the fallback and preserves an automatic result with the job tag", async () => {
  const r = await rig();
  const { notifier, displayed, current, optionsShown } = notificationRig();
  const sw = r.make(notifier);
  const tag = jobTag(account, job);
  const eventId = hex(7);
  await rawCommit(r.db, [STORES.meta], (tx) => {
    tx.objectStore(STORES.meta).put({ automatic: true }, "notification_settings");
  });
  r.inspect.mockResolvedValueOnce({ job_id: job, state: "open", session_applied: false });
  r.outcome({
    job_id: job,
    state: "completed",
    session_applied: false,
    response_event_id: eventId,
  });
  r.run.mockResolvedValueOnce({ kind: "completed", eventId, automatic: true });
  current.mockRejectedValueOnce(new Error("lookup failed"));
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await sw.push(push);
    expect(displayed.size).toBe(2);
    const result = displayed.get(tag);
    expect(result?.data).toMatchObject({ automatic: true });
    expect(
      optionsShown.every((options) => Reflect.get(options, "navigate") === "https://rime.example/"),
    ).toBe(true);
    vi.setSystemTime(Date.now() + 31_000);
    await r.make(notifier).cleanup();
    await notifier.collect();
    expect(displayed.size).toBe(1);
    expect(displayed.get(tag)).toBe(result);
    expect(r.inspect).toHaveBeenCalledTimes(2);
    expect(r.run).toHaveBeenCalledOnce();
    expect(r.changed).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test("a tick retries a failed approval display and uses generic text when details are off", async () => {
  const r = await rig();
  await savePreferences(r.pageDb(), false, false);
  r.show.mockRejectedValueOnce(new Error("unavailable"));
  await r.make().tick(account);
  expect((await r.mailbox.read({ account, device, job }))?.approvalNotified).toBeUndefined();
  await r.make().resume(account, job);
  expect(r.show.mock.lastCall?.[0].options).toMatchObject({
    body: NOTICE_ASK,
    tag: jobTag(account, job),
    renotify: false,
  });
  expect(r.show).toHaveBeenCalledTimes(2);
});

test("repeated notification failures report each error name once per worker", async () => {
  const r = await rig();
  const sw = r.make();
  const denied = new TypeError("permission denied");
  const aborted = new DOMException("temporarily unavailable", "AbortError");
  r.show
    .mockRejectedValueOnce(denied)
    .mockRejectedValueOnce(new TypeError("still denied"))
    .mockRejectedValueOnce(aborted);
  await sw.tick(account);
  await sw.tick(account);
  await sw.tick(account);
  expect(r.show).toHaveBeenCalledTimes(3);
  expect(r.report.mock.calls).toEqual([
    ["notification", denied],
    ["notification", aborted],
  ]);
});

test("G1/R5: a stalled notification lookup and journal cannot block claim or resume", async () => {
  const r = await rig();
  r.current.mockReturnValue(Promise.withResolvers<[]>().promise);
  r.reserve.mockReturnValue(Promise.withResolvers<void>().promise);
  r.outcome({ job_id: job, state: "open", session_applied: false });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const sw = r.make();
    const delivery = sw.push(push);
    await vi.advanceTimersByTimeAsync(249);
    expect(r.show).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(
      () => {
        expect(r.run).toHaveBeenCalledOnce();
      },
      { interval: 10 },
    );
    await vi.advanceTimersByTimeAsync(250);
    await delivery;
    expect(r.show.mock.lastCall?.[0].options.tag).toBe(UPDATE_TAG);
    expect(r.syncClock).toHaveBeenCalledOnce();
    expect(r.run).toHaveBeenCalledOnce();
    expect(r.reserve).toHaveBeenCalledWith(r.show.mock.lastCall?.[1]);

    r.outcome(wait);
    const ticking = sw.tick(account);
    await vi.waitFor(() => {
      expect(r.current).toHaveBeenCalledTimes(2);
    });
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => {
      expect(r.current).toHaveBeenCalledTimes(3);
    });
    await vi.advanceTimersByTimeAsync(250);
    await ticking;
    const row = await r.mailbox.read({ account, device, job });
    if (row === undefined) throw new Error("missing projected form");
    await r.mailbox.submit(row, { action: "deny" }, 100);
    await sw.resume(account, job);
    expect(r.current).toHaveBeenCalledTimes(3);
    expect(r.changed).toHaveBeenCalledTimes(2);
    expect(r.run).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  { enabled: false, details: true, sameEvent: true, body: undefined },
  { enabled: true, details: true, sameEvent: false, body: undefined },
  { enabled: true, details: false, sameEvent: true, body: "要求を自動処理しました" },
  {
    enabled: true,
    details: true,
    sameEvent: true,
    body: "04040404…040404 · 署名を自動処理しました",
  },
])(
  "automatic notification honors settings and the selected response ($enabled, $details, $sameEvent)",
  async ({ enabled, details, sameEvent, body }) => {
    const r = await rig();
    const eventId = hex(7);
    const sw = r.make();
    await savePreferences(r.pageDb(), details, enabled);
    r.inspect.mockResolvedValueOnce({ job_id: job, state: "open", session_applied: false });
    r.outcome({
      job_id: job,
      state: "completed",
      session_applied: false,
      response_event_id: sameEvent ? eventId : hex(8),
    });
    r.run.mockResolvedValueOnce({
      kind: "completed",
      eventId,
      automatic: true,
      client,
      display: { appName: "safe", method: "sign_event" },
    });
    await sw.push(push);
    expect(r.show).toHaveBeenCalledOnce();
    expect(r.show.mock.lastCall?.[0].options).toMatchObject(
      body === undefined
        ? sameEvent
          ? { body: JOB_NOTICES.automatic, tag: UPDATE_TAG, silent: true }
          : { body: JOB_NOTICES.handled, tag: UPDATE_TAG, silent: true }
        : { body, renotify: false, tag: jobTag(account, job) },
    );
  },
);

test("R6: behind refreshes the snapshot and retries the submitted choice once", async () => {
  const r = await rig();
  const sw = r.make();
  await sw.tick(account);
  const row = await r.mailbox.read({ account, device, job });
  if (row === undefined) throw new Error("missing projected form");
  await r.mailbox.submit(row, { action: "deny" }, 100);
  r.written.mockResolvedValueOnce({ result: "behind", head: 2 });
  await sw.resume(account, job);
  expect(r.written).toHaveBeenCalledTimes(2);
  expect(r.written.mock.calls[0]?.[0]).not.toBe(r.written.mock.calls[1]?.[0]);
  expect((await r.mailbox.read(row))?.phase).toBe("accepted");
});

test("R6: the refreshed head can invalidate a choice before it is retried", async () => {
  const r = await rig();
  const sw = r.make();
  await sw.tick(account);
  const row = await r.mailbox.read({ account, device, job });
  if (row === undefined) throw new Error("missing projected form");
  await r.mailbox.submit(row, { action: "deny" }, 100);
  r.written.mockImplementationOnce(() => {
    r.narrow(2);
    return Promise.resolve({ result: "behind", head: 2 });
  });
  await sw.resume(account, job);
  expect(r.written).toHaveBeenCalledOnce();
  expect(r.run).toHaveBeenCalledOnce();
  expect(await r.mailbox.read(row)).toBeUndefined();
});

test("U4/U5: does not project a pending draft before defer or claim an unchosen wait", async () => {
  const r = await rig();
  const sw = r.make();
  r.outcome({ job_id: job, state: "open", session_applied: false });
  await sw.tick(account);
  expect(await r.mailbox.list(account, device)).toEqual([]);
  r.outcome(wait);
  await sw.tick(account);
  expect(await r.mailbox.list(account, device)).toMatchObject([{ fence: 1, phase: "ready" }]);
  await sw.tick(account);
  expect(r.run).not.toHaveBeenCalled();
  expect(r.changed).toHaveBeenCalledOnce();
});

test("R1d-2: the pending row follows the committed ready form with its fence, before delivery", async () => {
  const r = await rig();
  const diagnostic =
    vi.fn<NonNullable<ConstructorParameters<typeof SharedWorker>[0]["diagnostic"]>>();
  const order: string[] = [];
  diagnostic.mockImplementation((event) => {
    order.push(event);
  });
  const deliver = vi.fn<ReturnType<typeof approvalDelivery>>(async () => {
    order.push("delivered");
    // The form is already committed when the pending row is written.
    expect(await r.mailbox.read({ account, device, job })).toMatchObject({ phase: "ready" });
  });
  await r.make(undefined, deliver, diagnostic).tick(account);
  expect(diagnostic.mock.calls.filter(([event]) => event === "pending")).toEqual([
    ["pending", job, { fence: 1, result: "ready" }],
  ]);
  expect(order.indexOf("pending")).toBeLessThan(order.indexOf("delivered"));
  // An unchanged projection writes no second row.
  await r.make(undefined, deliver, diagnostic).tick(account);
  expect(diagnostic.mock.calls.filter(([event]) => event === "pending")).toHaveLength(1);
});

test("U6/U10: after a restarted worker reads the stored decision, it publishes once and resumes", async () => {
  const r = await rig();
  await r.make().tick(account);
  const row = await r.mailbox.read({ account, device, job });
  if (row === undefined) throw new Error("missing projected form");
  await expect(r.mailbox.submit(row, { action: "once", template: "minimal" }, 100)).resolves.toBe(
    true,
  );
  await expect(r.mailbox.submit(row, { action: "deny" }, 100)).resolves.toBe(false);
  await r.make().resume(account, job);
  await r.make().tick(account);
  expect(r.written).toHaveBeenCalledExactlyOnceWith(
    expect.any(Object),
    expect.objectContaining({
      action: "once",
      template: "minimal",
      approvalFence: 1,
      pendingAuthor: device,
    }),
  );
  expect(r.run).toHaveBeenCalledTimes(2);
  expect((await r.mailbox.read(row))?.phase).toBe("accepted");
});

test("U8: a narrowing after projection discards the old form and forwards no stale choice", async () => {
  const r = await rig();
  const sw = r.make();
  await sw.tick(account);
  const row = await r.mailbox.read({ account, device, job });
  if (row === undefined) throw new Error("missing projected form");
  await r.mailbox.submit(row, { action: "deny" }, 100);
  r.narrow(2);
  await sw.resume(account, job);
  expect(r.written).not.toHaveBeenCalled();
  expect(r.run).toHaveBeenCalledOnce();
  expect(await r.mailbox.read(row)).toBeUndefined();
});

test("U11: conflict backoff reads outcome and resumes promptly when a lease is released", async () => {
  const r = await rig();
  const sw = r.make();
  await sw.tick(account);
  const row = await r.mailbox.read({ account, device, job });
  if (row === undefined) throw new Error("missing projected form");
  await r.mailbox.submit(row, { action: "deny" }, 100);
  r.run.mockRejectedValueOnce(new ApiFailure("conflict", 409, 8000));
  await sw.resume(account, job);
  r.outcome({ ...wait, state: "open", lease_expires_at: 108 });
  await sw.resume(account, job);
  expect(r.run).toHaveBeenCalledTimes(1);
  r.outcome(wait);
  await sw.resume(account, job);
  expect(r.run).toHaveBeenCalledTimes(2);
  expect(r.written).toHaveBeenCalledOnce();
});

test.each(["closed", "expired_with_response", "completed"] as const)(
  "U13/U14: an old notice for a %s job is temporary and the form is removed",
  async (state) => {
    const r = await rig();
    const sw = r.make();
    await sw.push(push);
    expect(r.show).toHaveBeenCalledOnce();
    r.outcome({ state, job_id: job, session_applied: false });
    r.time(deadline);
    await sw.push(push);
    expect(r.show).toHaveBeenCalledTimes(2);
    expect(r.run).not.toHaveBeenCalled();
    expect(await r.mailbox.list(account, device)).toEqual([]);
  },
);

test("U8/U13: approval submit rejects a changed display digest, wrong fence or elapsed deadline", async () => {
  const r = await rig();
  await r.mailbox.project(account, device, wait, pending, undefined, stop);
  const row = await r.mailbox.read({ account, device, job });
  if (row === undefined) throw new Error("missing projected form");
  await expect(r.mailbox.submit({ ...row, digest: hex(7) }, { action: "deny" }, 100)).resolves.toBe(
    false,
  );
  await expect(r.mailbox.submit({ ...row, fence: 2 }, { action: "deny" }, 100)).resolves.toBe(
    false,
  );
  await expect(r.mailbox.submit(row, { action: "deny" }, deadline)).resolves.toBe(false);
  expect((await r.mailbox.read(row))?.phase).toBe("ready");
});

test("U9/U15: an ordinary delivery that releases leaves the mailbox empty", async () => {
  const r = await rig();
  r.outcome({ job_id: job, state: "open", session_applied: false });
  r.run.mockResolvedValueOnce({ kind: "released" });
  await r.make().push(push);
  expect(r.run).toHaveBeenCalledOnce();
  expect(r.locks.free).toBe(true);
  expect(r.show).toHaveBeenCalledOnce();
  expect(r.changed).not.toHaveBeenCalled();
  expect(await r.mailbox.list(account, device)).toEqual([]);
});

test("U12: verified revocation deletes one device's projection in the same transaction", async () => {
  const r = await rig();
  const other = hex(33);
  await r.mailbox.project(account, device, wait, pending, undefined, stop);
  const saved = await r.mailbox.read({ account, device, job });
  await rawPut(r.db, STORES.approvalMailbox, ["shared", account, other, job], {
    ...saved,
    device: other,
  });
  const origin = "https://rime.example";
  await rawCommit(r.db, [STORES.approvalMailbox, STORES.permissionLog], (tx) => {
    clearSharedMailboxIn(tx, account, device);
    tx.objectStore(STORES.permissionLog).put(true, [origin, account, device, "revoked"]);
  });
  await expect(r.make().resume(account, job)).resolves.toBeUndefined();
  expect(await r.mailbox.list(account, device)).toHaveLength(0);
  expect(await r.mailbox.list(account, other)).toHaveLength(1);
});

test("U14: a response that lands after the lock is released cannot claim or publish a form", async () => {
  const r = await rig();
  vi.useFakeTimers();
  const response = Promise.withResolvers<JobOutcome>();
  r.inspect.mockImplementationOnce(() => response.promise);
  try {
    const active = r.make().push(push);
    await vi.advanceTimersByTimeAsync(18_000);
    await active;
    expect(r.locks.free).toBe(true);
    response.resolve(wait);
    await vi.advanceTimersByTimeAsync(0);
    expect(r.run).not.toHaveBeenCalled();
    expect(r.changed).not.toHaveBeenCalled();
    expect(r.show).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

test("observability: the approval stage is notified once, when the notice is really shown, with only the job", async () => {
  const r = await rig();
  r.show.mockRejectedValueOnce(new Error("unavailable"));
  await r.make().tick(account);
  expect(r.stage).not.toHaveBeenCalled();
  await r.make().resume(account, job);
  expect(r.stage.mock.calls).toEqual([["approval_requested", job]]);
  // Already notified: the following wake shows nothing and notifies nothing.
  await r.make().resume(account, job);
  expect(r.stage).toHaveBeenCalledTimes(1);
});

test("observability: a throwing observer or a missing one never changes the notification flow", async () => {
  const r = await rig();
  r.stage.mockImplementation(() => {
    throw new Error("observer exploded");
  });
  await r.make().tick(account);
  expect(r.show).toHaveBeenCalledOnce();
  expect(await r.mailbox.read({ account, device, job })).toMatchObject({ approvalNotified: true });
  expect(r.report).not.toHaveBeenCalled();
});

test.each([
  {
    order: "scoped rejects before fallback starts",
    rejectAt: 280,
    commonDelay: 1,
    commonFirst: false,
  },
  {
    order: "scoped rejects while fallback is pending",
    rejectAt: 460,
    commonDelay: 150,
    commonFirst: true,
  },
])("I3d rollback: delivers the common notice before push ends ($order)", async (scenario) => {
  const r = await rig();
  const tag = jobTag(account, job);
  const { notifier, current, listing } = notificationRig();
  const sw = r.make(notifier);
  await sw.tick(account);
  expect(listing().map((notice) => notice.tag)).toEqual([tag]);

  const lookupDelays = [30, 30, 125];
  let lookups = 0;
  current.mockImplementation(async () => {
    const delay = lookupDelays[lookups++] ?? 0;
    if (delay > 0)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay);
      });
    return listing();
  });
  const show = notifier.show;
  const events: string[] = [];
  r.outcome({ job_id: job, state: "open", session_applied: false });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const start = Date.now();
    const showRequest = vi.spyOn(notifier, "show").mockImplementation(async (spec, instance) => {
      if (spec.options.tag === tag) {
        events.push("scoped requested");
        await new Promise<void>((resolve) => {
          setTimeout(resolve, Math.max(0, start + scenario.rejectAt - Date.now()));
        });
        events.push("scoped rejected");
        throw new Error("scoped display rejected after waiting");
      }
      events.push("common requested");
      await new Promise<void>((resolve) => {
        setTimeout(resolve, scenario.commonDelay);
      });
      await show(spec, instance);
      events.push("common shown");
    });
    const observations = { pushDone: false };
    const delivery = sw.push(push).then(() => {
      observations.pushDone = true;
      return listing().map((notice) => notice.tag);
    });
    /* oxlint-disable eslint/no-await-in-loop -- let native IDB work settle between timer advances */
    for (let i = 0; i < 500 && !observations.pushDone; i++) {
      await vi.advanceTimersByTimeAsync(5);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    /* oxlint-enable eslint/no-await-in-loop */
    expect(observations.pushDone).toBe(true);
    expect(await delivery).toEqual([UPDATE_TAG]);
    expect(showRequest.mock.calls.map(([spec]) => spec.options.tag)).toEqual([tag, UPDATE_TAG]);
    expect(events).toEqual(
      scenario.commonFirst
        ? ["scoped requested", "common requested", "scoped rejected", "common shown"]
        : ["scoped requested", "scoped rejected", "common requested", "common shown"],
    );
  } finally {
    vi.useRealTimers();
  }
});

test("I3d rollback: an automatic result is visible by push end when common displays all reject", async () => {
  const r = await rig();
  await savePreferences(r.pageDb(), false, true);
  const { notifier, current, listing } = notificationRig();
  const show = notifier.show;
  const eventId = hex(7);
  const diagnostic =
    vi.fn<NonNullable<ConstructorParameters<typeof SharedWorker>[0]["diagnostic"]>>();
  const sw = r.make(notifier, undefined, diagnostic);
  current.mockRejectedValueOnce(new Error("first list unavailable"));
  r.inspect.mockResolvedValueOnce({ job_id: job, state: "open", session_applied: false });
  r.outcome({
    job_id: job,
    state: "completed",
    session_applied: false,
    response_event_id: eventId,
  });
  const automatic = Promise.withResolvers<Awaited<ReturnType<typeof r.run>>>();
  r.run.mockReturnValueOnce(automatic.promise);
  const firstCommon = Promise.withResolvers<void>();
  let commonAttempts = 0;
  vi.spyOn(notifier, "show").mockImplementation(async (spec, instance) => {
    if (spec.options.tag !== UPDATE_TAG) return show(spec, instance);
    commonAttempts++;
    if (commonAttempts === 1) await firstCommon.promise;
    throw new Error("common notification explicitly rejected");
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const start = Date.now();
    const delivery = sw.push(push).then(() => listing());
    const advanceTo = async (target: number) => {
      /* oxlint-disable eslint/no-await-in-loop -- let native IDB work settle between timer advances */
      while (Date.now() - start < target) {
        await vi.advanceTimersByTimeAsync(5);
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
      /* oxlint-enable eslint/no-await-in-loop */
    };
    await advanceTo(5700);
    expect(commonAttempts).toBe(3);
    automatic.resolve({ kind: "completed", eventId, automatic: true });
    await advanceTo(5800);
    firstCommon.resolve();
    await advanceTo(6010);

    const visibleAtPushEnd = await delivery;
    expect(visibleAtPushEnd).toHaveLength(1);
    expect(visibleAtPushEnd[0]?.tag).toBe(jobTag(account, job));
    expect(visibleAtPushEnd[0]?.data).toMatchObject({ automatic: true });
    expect(diagnostic.mock.calls.some(([event]) => event === "notice-push-unshown")).toBe(false);
  } finally {
    firstCommon.resolve();
    vi.useRealTimers();
  }
});

test("R1d-2 fix 5: only a push's own job handling delivers with the push signal; a page-started resume does not", async () => {
  vi.stubGlobal("RIME_PUSH_DELIVERY_DROP", true);
  const r = await rig();
  const pushed = new WeakSet<AbortSignal>();
  const pushSignal = (signal: AbortSignal): AbortSignal => {
    const scoped = AbortSignal.any([signal]);
    pushed.add(scoped);
    return scoped;
  };
  const fromPush: boolean[] = [];
  const deliver = vi.fn<ReturnType<typeof approvalDelivery>>((_account, _job, signal) => {
    fromPush.push(pushed.has(signal));
    return Promise.resolve();
  });
  const sw = r.make(undefined, deliver, undefined, undefined, { pushSignal });
  await sw.push(push);
  expect(fromPush).toEqual([true]);
  // The page-started resume of the same job re-projects the form and delivers with its own signal.
  await rawCommit(r.db, [STORES.approvalMailbox], (tx) => {
    clearSharedMailboxIn(tx, account, device);
  });
  await sw.resume(account, job);
  expect(fromPush).toEqual([true, false]);
  // Without the hook (the product), the signal is the plain one.
  await rawCommit(r.db, [STORES.approvalMailbox], (tx) => {
    clearSharedMailboxIn(tx, account, device);
  });
  await r.make(undefined, deliver).push(push);
  expect(fromPush).toEqual([true, false, false]);
  // Outside the test builds (the constant is false), the hook is never called.
  vi.stubGlobal("RIME_PUSH_DELIVERY_DROP", false);
  await rawCommit(r.db, [STORES.approvalMailbox], (tx) => {
    clearSharedMailboxIn(tx, account, device);
  });
  await r.make(undefined, deliver, undefined, undefined, { pushSignal }).push(push);
  expect(fromPush).toEqual([true, false, false, false]);
  vi.unstubAllGlobals();
});

function refusingRulesWrite(rules: string): ApiClient {
  return new ApiClient(
    approvalFixtureOrigin,
    2,
    { publicKey: device, signRequest: () => "test" },
    (input) =>
      Promise.resolve(
        typeof input === "string" && input.endsWith("/v1/server")
          ? Response.json({ ...serverInfo(2), rules_id: rules })
          : Response.json({ error: { code: "conflict" } }, { status: 409 }),
      ),
  );
}

test.each([
  {
    rules: "ab".repeat(32),
    message: "Rime が新しくなりました。一度開くと更新が終わり、署名を再開します。",
    code: "protocol_mismatch",
  },
  { rules: currentSyncRules().rules_id, message: undefined, code: "conflict" },
])("the SW distinguishes a write conflict with rules $rules", async ({ rules, message, code }) => {
  const r = await rig();
  r.outcome({ job_id: job, state: "open", session_applied: false });
  const api = refusingRulesWrite(rules);
  const diagnostic =
    vi.fn<NonNullable<ConstructorParameters<typeof SharedWorker>[0]["diagnostic"]>>();
  r.run.mockImplementation(() => api.request("POST", "/v1/sync/records", {}));
  try {
    await r.make(undefined, undefined, diagnostic).push(push);
    expect(r.report).toHaveBeenCalledWith("approval.job", expect.objectContaining({ code }));
    const mismatch = diagnostic.mock.calls.some(([event]) => event === "rules-mismatch");
    expect(mismatch).toBe(message !== undefined);
    expect(r.show.mock.calls.some(([notice]) => notice.options.body === message)).toBe(
      message !== undefined,
    );
  } finally {
    r.db.close();
  }
});

test("the SW shows the update when resuming a submitted approval against newer rules", async () => {
  const r = await rig();
  const worker = r.make();
  const api = refusingRulesWrite("ab".repeat(32));
  try {
    await worker.tick(account);
    const row = must(await r.mailbox.read({ account, device, job }));
    await r.mailbox.submit(row, { action: "deny" }, 100);
    r.written.mockImplementationOnce(() => api.request("POST", "/v1/sync/records", {}));
    r.show.mockClear();

    await worker.resume(account, job);
    expect((await r.mailbox.read(row))?.phase).toBe("submitted");
    expect(r.run).not.toHaveBeenCalled();
    expect(r.show.mock.calls[0]?.[0].options).toMatchObject({
      body: "Rime が新しくなりました。一度開くと更新が終わり、署名を再開します。",
      renotify: false,
    });
  } finally {
    r.db.close();
  }
});

describe("t507: an app that connected by bunker URI without an approval", () => {
  const pairing: Pairing = {
    client,
    jobId: job,
    permissions: { signKinds: [1, 6, 7, 16, 1111], crypto: [] },
    display: {
      appName: "0404",
      method: "connect",
      clientMetadata: { name: "Example Notes", host: "notes.example" },
    },
    state: "connected",
  };
  const eventId = hex(7);
  const named =
    "未検証のアプリ 『Example Notes』 · 04040404…040404（未検証のサイト notes.example） がつながりました · 追加した自動署名: ノート（投稿）、リポスト、リアクション、汎用リポスト ほか 1 種類 · 切断はここから";
  const url = `/clients?sheet=client&c=${client.slice(0, 16)}`;

  test.each([
    [true, named],
    [false, "アプリがつながりました。開いて確かめてください"],
  ])("always tells the user, with a link to disconnect it (details: %s)", async (details, body) => {
    const r = await rig();
    await savePreferences(r.pageDb(), details, false);
    r.inspect.mockResolvedValueOnce({ job_id: job, state: "open", session_applied: false });
    r.outcome({
      job_id: job,
      state: "completed",
      session_applied: true,
      response_event_id: eventId,
    });
    r.run.mockResolvedValueOnce({
      kind: "completed",
      eventId,
      automatic: true,
      client,
      display: must(pairing.display),
      paired: pairing.permissions,
    });
    await r.make().push(push);
    const shown = r.show.mock.lastCall?.[0].options;
    expect(shown).toMatchObject({ body, tag: jobTag(account, job), data: { url } });
    expect(shown?.body).not.toContain("承認");
  });

  test("a device that gets the push after another one finished shows the same notice", async () => {
    const r = await rig();
    r.paired.mockReturnValue(pairing);
    r.outcome({
      job_id: job,
      state: "completed",
      session_applied: true,
      response_event_id: eventId,
    });
    await r.make().push(push);
    expect(r.run).not.toHaveBeenCalled();
    expect(r.show.mock.lastCall?.[0].options).toMatchObject({ body: named, data: { url } });
  });
});

describe("B1: SW event lifetime and the job lock (t442 options 2 and 6)", () => {
  type Diagnostic = NonNullable<ConstructorParameters<typeof SharedWorker>[0]["diagnostic"]>;

  test("a display that outlives its common-notice attempt (the loser of `within`) stays in the event", async () => {
    const r = await rig();
    const { scopes, event, state, ending } = eventRig();
    const sw = r.make(undefined, undefined, undefined, undefined, {
      adopt: scopes.adopt,
      live: scopes.live,
    });
    r.current.mockRejectedValue(new Error("lookup failed"));
    let open = 0;
    r.show.mockImplementation(async () => {
      open += 1;
      await sleep(400);
      open -= 1;
    });
    const scope = scopes.open(event, "push");
    scope.waitUntil(sw.push(push));
    scope.close();
    await ending();
    expect(state.ended).toBe(true);
    expect(r.show).toHaveBeenCalled();
    expect(open).toBe(0);
  });

  test("work past the 12 s cutoff stays in the event until it settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const r = await rig();
      const { scopes, event, state, ending } = eventRig();
      const sw = r.make(undefined, undefined, undefined, undefined, {
        adopt: scopes.adopt,
        live: scopes.live,
      });
      const gate = Promise.withResolvers<void>();
      let reached = false;
      r.afterOpen(async () => {
        reached = true;
        await gate.promise;
      });
      const scope = scopes.open(event, "message");
      let ticked = false;
      scope.waitUntil(
        (async () => {
          await sw.tick(account);
          ticked = true;
        })(),
      );
      scope.close();
      const ended = ending();
      await vi.waitFor(() => {
        expect(reached).toBe(true);
      });
      // The cutoff, then the release reserve of the Tenure: the tick gives up on the session.
      await vi.advanceTimersByTimeAsync(12_000 + 5_000);
      expect(ticked).toBe(true);
      expect(state.ended).toBe(false);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await ended;
      expect(state.ended).toBe(true);
      expect(scopes.outstanding()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a display reservation that settles after the event still finishes (Cache Storage is not gated by live)", async () => {
    const r = await rig();
    let live = true;
    const finished = vi.fn<(tag: string, instance: string, shown: boolean) => Promise<void>>(noOp);
    const began = vi.fn<(tag: string, instance: string) => Promise<boolean>>(async () => {
      await sleep(300);
      return true;
    });
    const notifier = {
      current: r.current,
      show: r.show,
      reserve: r.reserve,
      observeJob: () => Promise.resolve(true),
      beginJobDisplay: began,
      finishJobDisplay: finished,
    } as unknown as NotificationCleanup;
    const sw = r.make(notifier, undefined, undefined, undefined, {
      adopt: () => {},
      live: () => live,
    });
    await sw.push(push);
    expect(began).toHaveBeenCalled();
    // The push gave up on each reservation after 100 ms, and its event has ended.
    live = false;
    const reservations = began.mock.calls.map(([tag, instance]) => [tag, instance, false]);
    await vi.waitFor(() => {
      expect(finished.mock.calls).toEqual(reservations);
    });
  });

  test("a resume or tick that finds the job's lock held logs job-lock-busy", async () => {
    const r = await rig();
    const diagnostic = vi.fn<Diagnostic>();
    const gate = Promise.withResolvers<void>();
    r.afterOpen(holdFirst(gate.promise));
    const holder = r.make().resume(account, job);
    await vi.waitFor(() => {
      expect(r.locks.free).toBe(false);
    });
    const other = r.make(undefined, undefined, diagnostic);
    await other.resume(account, job);
    await other.tick(account);
    expect(diagnostic.mock.calls.filter(([event]) => event === "job-lock-busy")).toEqual([
      ["job-lock-busy", job, {}],
      ["job-lock-busy", job, {}],
    ]);
    gate.resolve();
    await holder;
  });

  test.each([
    ["never", false],
    ["committing", true],
  ] as const)(
    "a fence release that never settles by itself (%s) is waited for at most 2.5 s, and the job's failure still counts",
    async (kind, kept) => {
      const r = await rig();
      const diagnostic = vi.fn<Diagnostic>();
      const { scopes } = eventRig();
      let stall: ReturnType<typeof stallTransactions> | undefined;
      r.inspect.mockImplementation(() => {
        // From here on every readwrite (the fence release included) never settles, as behind a frozen holder.
        stall = stallTransactions(kind);
        return Promise.reject(new Error("outcome failed"));
      });
      const sw = r.make(undefined, undefined, diagnostic, undefined, { adopt: scopes.adopt });
      try {
        const started = Date.now();
        const settled = await Promise.race([
          sw.resume(account, job).then(() => true),
          sleep(5_000).then(() => false),
        ]);
        expect(settled).toBe(true);
        expect(Date.now() - started).toBeLessThan(4_000);
        const events = diagnostic.mock.calls.map(([event]) => event);
        // Its own 2 s end it, unless its commit is on the way: then the event keeps it.
        expect(events.includes("job-release-pending")).toBe(kept);
        expect(events).toContain("job-failed");
        expect(scopes.outstanding()).toBe(kept ? 1 : 0);
      } finally {
        stall?.restore();
      }
    },
    10_000,
  );
});

const openJob = (id: string): JobOutcome => ({ job_id: id, state: "open", session_applied: false });
const finishedJob = (id: string): JobOutcome => ({
  job_id: id,
  state: "completed",
  session_applied: true,
  response_event_id: hex(9),
});
/** What a device that comes second reads: the first one holds the lease. */
const takenJob = (id: string): JobOutcome => ({ ...openJob(id), lease_expires_at: 900 });

/** Requests that take `workMs` each, and a list like the iPhone's: no replacement by tag, no early close. */
async function phone(workMs: number, result: Partial<PushResult> = {}) {
  const r = await rig();
  const outcomes = new Map<string, JobOutcome>();
  r.inspect.mockImplementation((id) => Promise.resolve(outcomes.get(id) ?? openJob(id)));
  r.run.mockImplementation(async ({ job_id: id }) => {
    await sleep(workMs);
    outcomes.set(id, finishedJob(id));
    return {
      kind: "completed",
      automatic: true,
      eventId: hex(9),
      client,
      display,
      result: "ok",
      ...result,
    };
  });
  const platform = notificationRig({
    replaceByTag: false,
    refuseEarlyClose: true,
    // As the service worker wires it (`service-worker/main.ts`).
    slotAvailable: (tag) => sw.noticeClosed(tag),
  });
  const sw: SharedWorker = r.make(platform.notifier);
  return {
    ...r,
    outcomes,
    platform,
    sw,
    send: (id: string, lane?: string) =>
      sw.push({ ...push, job_id: id, ...(lane !== undefined && { lane }) }),
    texts: () => platform.optionsShown.map(({ body }) => body),
  };
}

/** Run `work` on a fake clock, slowly enough for the real storage to keep up. */
async function onFakeClock(work: () => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const state = { settled: false };
  const running = work().finally(() => {
    state.settled = true;
  });
  try {
    /* oxlint-disable eslint/no-await-in-loop -- one small step after the other */
    while (!state.settled) {
      await vi.advanceTimersByTimeAsync(10);
      for (let turn = 0; turn < 5; turn += 1)
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
    }
    /* oxlint-enable eslint/no-await-in-loop */
    await running;
  } finally {
    vi.useRealTimers();
  }
}

describe("t567: a run that lost its claims to the other device's records", () => {
  const lost = { kind: "released", overtaken: true } as const;

  test("one more run follows after 1 to 1.5 s, and a second loss is the last one", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      const starts: number[] = [];
      p.run.mockImplementation(() => {
        starts.push(Date.now());
        return Promise.resolve(lost);
      });
      await p.send(job);
      expect(starts).toHaveLength(2);
      const waited = must(starts[1]) - must(starts[0]);
      expect(waited).toBeGreaterThanOrEqual(1000);
      expect(waited).toBeLessThan(1700);
    });
  });

  test("the next request of the device does not wait for it", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      const order: string[] = [];
      p.run.mockImplementation(({ job_id: id }) => {
        order.push(id);
        return Promise.resolve(order.length === 1 ? lost : { kind: "released" });
      });
      await Promise.all([p.send(job), p.send(hex(11))]);
      expect(order).toEqual([job, hex(11), job]);
    });
  });

  test.each([
    ["another end", () => Promise.resolve({ kind: "released" } as const)],
    ["a limit", () => Promise.reject(new ApiFailure("rate_limited", 429))],
    ["a lost network", () => Promise.reject(new ApiFailure("unavailable"))],
    ["another device's lease", () => Promise.reject(new ApiFailure("conflict", 409, 8000))],
  ])("no second run after %s", async (_name, ending) => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.run.mockImplementation(ending);
      await p.send(job);
      expect(p.run).toHaveBeenCalledOnce();
    });
  });

  test.each([
    ["the other device has the request", 0, takenJob],
    ["the user is being asked", 0, () => wait],
    ["the time left does not suffice", 6500, openJob],
  ])("no second run if %s", async (_name, workMs, later) => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.run.mockImplementation(async () => {
        await sleep(workMs);
        p.outcomes.set(job, later(job));
        return lost;
      });
      await p.send(job);
      expect(p.run).toHaveBeenCalledOnce();
    });
  });

  test("no second run if the request has ended meanwhile, and the notice says so", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.run.mockImplementation(() => {
        p.outcomes.set(job, finishedJob(job));
        return Promise.resolve(lost);
      });
      await p.send(job);
      expect(p.run).toHaveBeenCalledOnce();
      expect(p.texts()).toEqual([JOB_NOTICES.handled]);
    });
  });

  /**
   * The phone corrects its clock by `stepMs` at `stepAt`. The first run loses at `lostAt`, and another request then has
   * the turn for `otherMs`. The second run stalls. Returned: how many runs the request got, and when the last was cut.
   */
  async function correctedClock(lostAt: number, otherMs: number, stepAt: number, stepMs: number) {
    const p = await phone(0);
    const start = performance.now();
    const seen = { runs: 0, cutAt: 0 };
    p.run.mockImplementation(async ({ job_id: id }) => {
      if (id !== job) await sleep(otherMs);
      else if ((seen.runs += 1) === 1) await sleep(lostAt);
      else {
        must(p.signals.at(-1)).addEventListener("abort", () => {
          seen.cutAt = performance.now() - start;
        });
        await new Promise(() => {});
      }
      return id === job ? lost : { kind: "released" };
    });
    setTimeout(() => {
      vi.setSystemTime(Date.now() + stepMs);
    }, stepAt);
    await Promise.all([p.send(job), ...(otherMs > 0 ? [p.send(hex(11))] : [])]);
    return seen;
  }

  test.each([
    ["before the wait", 6500, 0, 6400],
    ["while the turn is waited for", 3500, 4500, 6000],
  ])("a clock set back %s adds no time: no second run", async (_name, lostAt, otherMs, stepAt) => {
    await onFakeClock(async () => {
      const seen = await correctedClock(lostAt, otherMs, stepAt, -4000);
      expect(seen.runs).toBe(1);
    });
  });

  test.each([
    ["back before the wait", 1000, 0, 900, -4000],
    ["back while the turn is waited for", 1000, 3000, 3500, -4000],
    ["forward", 1000, 0, 900, 60_000],
  ])("a clock set %s: the second run is cut 12 s after the push", async (_name, ...course) => {
    await onFakeClock(async () => {
      const seen = await correctedClock(...course);
      expect(seen.runs).toBe(2);
      expect(seen.cutAt).toBeGreaterThan(11_900);
      expect(seen.cutAt).toBeLessThan(12_200);
    });
  });
});

/** The order in which the requests are worked on, `workMs` each. */
async function line(workMs: number) {
  const p = await phone(workMs);
  const order: string[] = [];
  const work = must(p.run.getMockImplementation());
  p.run.mockImplementation((outcome, asking) => {
    order.push(outcome.job_id);
    return work(outcome, asking);
  });
  return { ...p, order };
}

describe("t570: connected apps take turns", () => {
  const list = hex(20);
  const note = hex(21);
  const many = Array.from({ length: 10 }, (_, index) => hex(100 + index));

  test("a list of one app holds back another app by one request, and all are answered", async () => {
    await onFakeClock(async () => {
      const p = await line(1900);
      await Promise.all([...many.map((id) => p.send(id, list)), p.send(job, note)]);
      expect(p.order.slice(0, 2)).toEqual([many[0], job]);
      expect(p.order.toSorted()).toEqual([...many, job].toSorted());
    });
  });

  test("pushes without a lane, as an older server sends them, keep their order", async () => {
    await onFakeClock(async () => {
      const p = await line(500);
      await Promise.all([...many.map((id) => p.send(id)), p.send(job)]);
      expect(p.order).toEqual([...many, job]);
    });
  });

  test("a request that waits in its lane has its notice after 5 s and is worked on later", async () => {
    await onFakeClock(async () => {
      const p = await line(1900);
      const start = Date.now();
      const last = must(many.at(-1));
      const shown: number[] = [];
      const show = must(p.platform.notifier.show);
      vi.spyOn(p.platform.notifier, "show").mockImplementation((...args) => {
        shown.push(Date.now() - start);
        return show.apply(p.platform.notifier, args);
      });
      await Promise.all(many.map((id) => p.send(id, list)));
      expect(p.order.at(-1)).toBe(last);
      // Every push has a notice by then, also those that still wait.
      expect(shown.filter((at) => at <= 6000).length).toBeGreaterThanOrEqual(many.length);
    });
  });

  test("a press goes before the lanes, although a push holds its request in one", async () => {
    await onFakeClock(async () => {
      const p = await line(1000);
      p.outcomes.set(job, wait);
      await p.mailbox.project(account, device, wait, pending, undefined, stop);
      const row = must(await p.mailbox.read({ account, device, job }));
      const pushes = [...many.map((id) => p.send(id, list)), p.send(job, list)];
      await sleep(100);
      await p.mailbox.submit(row, { action: "deny" }, 100);
      const written: string[][] = [];
      p.written.mockImplementationOnce(() => {
        written.push([...p.order]);
        return Promise.resolve({ result: "behind", head: 2 });
      });
      await p.sw.resume(account, job);
      await Promise.all(pushes);
      expect(written).toEqual([[many[0]]]);
    });
  });

  test("a press that comes while a push still asks for the lock of its request goes before the lanes, too", async () => {
    await onFakeClock(async () => {
      const p = await line(1000);
      const pushes = many.map((id) => p.send(id, list));
      await sleep(50);
      const granted = Promise.withResolvers<void>();
      const request = p.locks.request.bind(p.locks);
      vi.spyOn(p.locks, "request").mockImplementationOnce((name, options, use) =>
        request(name, options, async (lock) => {
          await granted.promise;
          return use(lock);
        }),
      );
      pushes.push(p.send(job, list));
      await sleep(50);
      await p.sw.resume(account, job);
      granted.resolve();
      await Promise.all(pushes);
      expect(p.order.slice(0, 2)).toEqual([many[0], job]);
      expect(p.order).toHaveLength(11);
    });
  });

  test("the clean-up of old notices puts no request before another app or before a press", async () => {
    await onFakeClock(async () => {
      const p = await line(1900);
      const swept = vi.spyOn(p.sw, "noticeClosed");
      const { notifier } = p.platform;
      /** One push event with its sweeps, as the service worker runs it. */
      const wake = async (id: string, lane: string) => {
        void notifier.collect();
        await p.send(id, lane);
        await p.sw.tick(account);
        await p.sw.cleanup();
        await notifier.collect();
      };
      const requests = Array.from({ length: 26 }, (_, index) => hex(100 + index));
      const pressed = hex(130);
      const other = hex(131);
      const wakes = requests.map((id) => wake(id, list));
      // The notices that came after 5 s are old enough to be closed now, and some of their requests still wait.
      await sleep(38_000);
      const before = p.order.length;
      const waiting = requests.filter((id) => !p.order.includes(id));
      wakes.push(wake(pressed, hex(22)), wake(other, note));
      await sleep(500);
      expect(
        waiting.filter((id) => swept.mock.calls.some(([tag]) => tag.includes(id))),
      ).not.toEqual([]);
      await p.sw.resume(account, pressed);
      await Promise.all(wakes);
      const next = p.order.slice(before);
      expect(p.order.toSorted()).toEqual([...requests, pressed, other].toSorted());
      expect(next.indexOf(pressed)).toBe(0);
      expect(next.indexOf(other)).toBeLessThanOrEqual(2);
    });
  }, 30_000);

  test("requests whose notices were closed, and which no push holds, take their turn as one app", async () => {
    await onFakeClock(async () => {
      const p = await line(1000);
      const [first, ...closed] = many;
      const work = [p.send(must(first), list), p.send(hex(131), note)];
      await sleep(100);
      work.push(...closed.map((id) => p.sw.noticeClosed(jobTag(account, id))));
      await sleep(100);
      const last = must(closed.at(-1));
      await p.sw.resume(account, last);
      await Promise.all(work);
      expect(p.order).toEqual([first, last, hex(131), ...closed.slice(0, -1)]);
    });
  });

  test("a later push for a request that the user opened does not wait in a lane", async () => {
    await onFakeClock(async () => {
      const p = await line(1000);
      p.run.mockImplementationOnce(({ job_id: id }) => {
        p.order.push(id);
        return Promise.reject(new ApiFailure("rate_limited", 429));
      });
      await p.sw.resume(account, job);
      await Promise.all([...many.map((id) => p.send(id, list)), p.send(job, list)]);
      expect(p.order.slice(0, 3)).toEqual([job, many[0], job]);
    });
  });

  test("the second run of a request waits in its lane and is still cut 12 s after the push", async () => {
    await onFakeClock(async () => {
      const p = await line(0);
      const start = performance.now();
      let runs = 0;
      let cutAt = 0;
      p.run.mockImplementation(async ({ job_id: id }) => {
        if (id !== job) await sleep(1500);
        else if ((runs += 1) > 1) {
          must(p.signals.at(-1)).addEventListener("abort", () => {
            cutAt = performance.now() - start;
          });
          await new Promise(() => {});
        }
        return id === job ? { kind: "released", overtaken: true } : { kind: "released" };
      });
      await Promise.all([p.send(job, note), ...many.map((id) => p.send(id, list))]);
      expect(runs).toBe(2);
      expect(cutAt).toBeGreaterThan(11_900);
      expect(cutAt).toBeLessThan(12_200);
    });
  });
});

describe("t552: a notice that is no longer true", () => {
  test("two requests with three pushes each, all at once: no notice asks to look at a finished request", async () => {
    await onFakeClock(async () => {
      const p = await phone(3200);
      await Promise.all([11, 12, 11, 12, 11, 12].map((id) => p.send(hex(id))));
      const texts = p.texts();
      expect(texts).toHaveLength(6);
      expect(texts.filter((text) => text === JOB_NOTICES.automatic)).toHaveLength(3);
      expect(texts.filter((text) => text === NOTICE_WORKING)).toHaveLength(3);
      // Each request was still claimed once.
      expect(p.run).toHaveBeenCalledTimes(2);
    });
  });

  test.each([
    ["denied", JOB_NOTICES.refused],
    ["error", JOB_NOTICES.failed],
  ] as const)("a second push of a request in hand says how it ended (%s)", async (result, text) => {
    await onFakeClock(async () => {
      const p = await phone(1000, { result });
      await Promise.all([p.send(job), p.send(job)]);
      expect(p.texts()).toEqual([text, text]);
      expect(p.run).toHaveBeenCalledOnce();
    });
  });

  test("a second push of a request that starts to wait for the user adds no second approval notice", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.run.mockImplementation(async () => {
        await sleep(1000);
        p.outcomes.set(job, wait);
        return { kind: "deferred" };
      });
      await Promise.all([p.send(job), p.send(job)]);
      expect(p.platform.optionsShown).toMatchObject([
        { tag: jobTag(account, job), data: { approvalFence: 1 } },
        { tag: UPDATE_TAG, body: NOTICE_ASK, silent: true },
      ]);
      expect(p.run).toHaveBeenCalledOnce();
    });
  });

  test("a push whose request never ends in the earlier push shows its own notice after 5 s", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      const never = Promise.withResolvers<PushResult>();
      p.run.mockReturnValue(never.promise);
      const first = p.send(job);
      const started = Date.now();
      await p.send(job);
      expect(Date.now() - started).toBeLessThan(6000);
      expect(p.texts()).toEqual([NOTICE_WORKING, NOTICE_WORKING]);
      never.resolve({ kind: "released" });
      await first;
    });
  });

  test("a device that comes second says that the request is finished, and only reads", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.outcomes.set(job, takenJob(job));
      p.run.mockRejectedValue(new ApiFailure("conflict", 409, 8000));
      setTimeout(() => {
        p.outcomes.set(job, finishedJob(job));
      }, 1500);
      await p.send(job);
      expect(p.texts()).toEqual([JOB_NOTICES.handled]);
      expect(p.run).toHaveBeenCalledOnce();
      expect(p.written).not.toHaveBeenCalled();
      const reads = p.inspect.mock.calls.length;
      await sleep(1500);
      expect(p.inspect).toHaveBeenCalledTimes(reads);
    });
  });

  test("a device that comes second shows a notice after 5 s although its read hangs", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.outcomes.set(job, takenJob(job));
      p.run.mockImplementation(() => {
        p.inspect.mockReturnValue(Promise.withResolvers<JobOutcome>().promise);
        return Promise.reject(new ApiFailure("conflict", 409, 8000));
      });
      const started = Date.now();
      await p.send(job);
      expect(Date.now() - started).toBeLessThan(6000);
      expect(p.texts()).toEqual([NOTICE_WORKING]);
      expect(p.inspect).toHaveBeenCalledTimes(2);
    });
  });

  test.each(["reply arrives", "reply lost"])(
    "a request that waits for the user is announced although two notices of it stand there already (%s)",
    async (reply) => {
      await onFakeClock(async () => {
        const p = await phone(0);
        const tag = jobTag(account, job);
        for (const instance of ["one", "two"]) {
          // oxlint-disable-next-line no-await-in-loop -- one notice after the other
          await p.platform.notifier.show(
            { title: "Rime", options: { tag, body: NOTICE_SHARED_JOB } },
            instance,
          );
        }
        p.run.mockImplementation(async (_outcome, asking) => {
          await sleep(5500);
          asking?.(asked);
          if (reply === "reply lost") throw new Error("reply lost");
          p.outcomes.set(job, wait);
          return { kind: "deferred" };
        });
        await p.send(job);
        expect(p.platform.optionsShown.slice(2)).toMatchObject([
          { tag: UPDATE_TAG, body: NOTICE_WORKING },
          { tag: UPDATE_TAG, body: NOTICE_ASK, data: { url: requestUrl } },
        ]);
        expect(p.platform.optionsShown.at(-1)?.silent).toBeUndefined();
      });
    },
  );

  test.each(["reply arrives", "reply lost"])(
    "a request that waits for the user is announced although the list cannot be read after the neutral notice (%s)",
    async (reply) => {
      await onFakeClock(async () => {
        const p = await phone(0);
        p.run.mockImplementation(async (_outcome, asking) => {
          await sleep(5500);
          p.platform.current.mockRejectedValue(new Error("list unavailable"));
          asking?.(asked);
          if (reply === "reply lost") throw new Error("reply lost");
          p.outcomes.set(job, wait);
          return { kind: "deferred" };
        });
        await p.send(job);
        expect(p.platform.optionsShown).toMatchObject([
          { tag: jobTag(account, job), body: NOTICE_WORKING },
          { tag: UPDATE_TAG, body: NOTICE_ASK, data: { url: requestUrl } },
        ]);
        expect(p.platform.optionsShown.at(-1)?.silent).toBeUndefined();
      });
    },
  );

  test("the approval is announced although the OS confirms the neutral notice just before it", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      const { notifier } = p.platform;
      const show = notifier.show.bind(notifier);
      vi.spyOn(notifier, "show")
        .mockImplementationOnce(async (...args) => {
          await show(...args);
          await sleep(300);
        })
        .mockImplementationOnce(async (...args) => {
          await sleep(400);
          await show(...args);
        });
      p.run.mockImplementation(async () => {
        await sleep(5100);
        p.platform.current.mockRejectedValue(new Error("list unavailable"));
        p.outcomes.set(job, wait);
        return { kind: "deferred" };
      });
      await p.send(job);
      expect(p.texts()).toEqual([NOTICE_WORKING, NOTICE_ASK]);
    });
  });

  test("a push that arrives while another watches reads the request itself, and shows the approval", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.outcomes.set(job, takenJob(job));
      p.run.mockRejectedValue(new ApiFailure("conflict", 409, 8000));
      const first = p.send(job);
      // After the last read of the first push: the other device asks, and the server tells this one.
      await sleep(4500);
      p.outcomes.set(job, wait);
      const started = Date.now();
      await p.send(job);
      expect(Date.now() - started).toBeLessThan(5000);
      await first;
      expect(p.platform.optionsShown).toMatchObject([
        { tag: jobTag(account, job), body: NOTICE_WORKING },
        { tag: jobTag(account, job), data: { approvalFence: 1 } },
      ]);
      expect(p.platform.optionsShown.at(-1)?.silent).toBeUndefined();
      expect(p.run).toHaveBeenCalledOnce();
    });
  });

  test("a push that takes over a watch goes on with it, inside its own 5 s", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.outcomes.set(job, takenJob(job));
      p.run.mockRejectedValue(new ApiFailure("conflict", 409, 8000));
      const at = (ms: number) => sleep(ms).then(() => p.send(job));
      const pushes = [at(0), at(300), at(3000)];
      setTimeout(() => {
        p.outcomes.set(job, finishedJob(job));
      }, 6500);
      await Promise.all(pushes);
      expect(p.texts()).toEqual([NOTICE_WORKING, NOTICE_WORKING, JOB_NOTICES.handled]);
      expect(p.run).toHaveBeenCalledOnce();
    });
  });

  test.each(["error", "stalled read"])(
    "a push whose earlier push ends without knowing anything reads the request itself (%s)",
    async (reason) => {
      await onFakeClock(async () => {
        const p = await phone(0);
        if (reason === "error")
          p.run.mockImplementation(async () => {
            await sleep(2000);
            throw new Error("no connection");
          });
        else
          p.inspect.mockImplementationOnce(async () => {
            // The session cuts a stalled read off.
            await sleep(12_000);
            throw new Error("aborted");
          });
        const first = p.send(job);
        await sleep(reason === "error" ? 1000 : 9000);
        p.outcomes.set(job, wait);
        const started = Date.now();
        await p.send(job);
        expect(Date.now() - started).toBeLessThan(5000);
        await first;
        expect(p.platform.optionsShown).toMatchObject([
          { tag: jobTag(account, job), body: NOTICE_SHARED_JOB },
          { tag: jobTag(account, job), data: { approvalFence: 1 } },
        ]);
        expect(p.run).toHaveBeenCalledTimes(reason === "error" ? 1 : 0);
      });
    },
  );

  test("a push that takes over and gets no answer either shows its own notice after 5 s, and claims nothing", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.run.mockImplementation(async () => {
        await sleep(2000);
        p.inspect.mockReturnValue(Promise.withResolvers<JobOutcome>().promise);
        throw new Error("no connection");
      });
      const first = p.send(job);
      await sleep(1000);
      const second = p.send(job);
      await sleep(4900);
      expect(p.texts()).toEqual([NOTICE_SHARED_JOB]);
      await sleep(400);
      expect(p.texts()).toEqual([NOTICE_SHARED_JOB, NOTICE_SHARED_JOB]);
      await Promise.all([first, second]);
      expect(p.platform.optionsShown).toHaveLength(2);
      expect(p.run).toHaveBeenCalledOnce();
    });
  });

  test("a push that takes over from one that got no claim claims the request once no device has it", async () => {
    await onFakeClock(async () => {
      const p = await phone(100);
      p.outcomes.set(job, takenJob(job));
      p.run.mockRejectedValueOnce(new ApiFailure("conflict", 409, 8000));
      setTimeout(() => {
        // The other device stopped, and its lease ran out.
        p.outcomes.set(job, openJob(job));
      }, 2000);
      await Promise.all([p.send(job), sleep(1500).then(() => p.send(job))]);
      expect(p.texts()).toEqual([NOTICE_SHARED_JOB, JOB_NOTICES.automatic]);
      expect(p.run).toHaveBeenCalledTimes(2);
    });
  });

  test("a push that takes over from one that had the claim and gave it back claims nothing", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.run.mockImplementation(async () => {
        await sleep(1000);
        return { kind: "released" };
      });
      await Promise.all([p.send(job), p.send(job), p.send(job)]);
      expect(p.run).toHaveBeenCalledOnce();
    });
  });

  test("the takeover waits for the lock, which the earlier push releases later than its result", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      const request = p.locks.request.bind(p.locks);
      vi.spyOn(p.locks, "request").mockImplementation((name, options, use) =>
        request(name, options, async (lock) => {
          try {
            return await use(lock);
          } finally {
            if (lock !== null) await sleep(150);
          }
        }),
      );
      p.outcomes.set(job, takenJob(job));
      p.run.mockRejectedValue(new ApiFailure("conflict", 409, 8000));
      const first = p.send(job);
      await sleep(4500);
      p.outcomes.set(job, wait);
      await p.send(job);
      await first;
      expect(p.platform.optionsShown.at(-1)).toMatchObject({ data: { approvalFence: 1 } });
      expect(p.platform.optionsShown).toHaveLength(2);
    });
  });

  test("a conflict after the user's choice keeps the neutral text: nothing looks for the end", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.outcomes.set(job, wait);
      await p.sw.tick(account);
      await p.mailbox.submit(
        must(await p.mailbox.read({ account, device, job })),
        { action: "deny" },
        100,
      );
      p.run.mockImplementation((_outcome, asking) => {
        // The permissions changed after the press, so the press is no longer what this push knows.
        // oxlint-disable-next-line unicorn/no-useless-undefined -- the signer says so with this argument
        asking?.(undefined);
        return Promise.reject(new ApiFailure("conflict", 409, 8000));
      });
      await p.send(job);
      expect(p.texts().at(-1)).toBe(NOTICE_SHARED_JOB);
      expect(p.run).toHaveBeenCalledOnce();
    });
  });

  test("a request that no device works on, or a server that does not answer, keeps the neutral text", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.run.mockRejectedValue(new ApiFailure("conflict", 409, 8000));
      await p.send(job);
      p.inspect.mockReturnValue(Promise.withResolvers<JobOutcome>().promise);
      await p.send(hex(11));
      expect(p.texts()).toEqual([NOTICE_SHARED_JOB, NOTICE_SHARED_JOB]);
    });
  });
});

const limited = () => new ApiFailure("rate_limited", 429, 20_000);

describe("t561: the server refuses a push for now", () => {
  test("the push says so once, without sound, and a later push of the request tells its end", async () => {
    await onFakeClock(async () => {
      const p = await phone(100);
      p.run.mockRejectedValueOnce(limited());
      await p.send(job);
      expect(p.texts()).toEqual([JOB_NOTICES.postponed]);
      expect(p.platform.optionsShown[0]).toMatchObject({
        silent: true,
        data: { url: requestUrl },
      });
      await p.send(job);
      expect(p.texts()).toEqual([JOB_NOTICES.postponed, JOB_NOTICES.automatic]);
    });
  });

  test("a limit that no waiting lifts is not called a short one", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      // The cap on known apps: the server names no time.
      p.run.mockRejectedValueOnce(new ApiFailure("rate_limited", 429));
      await p.send(job);
      expect(p.texts()).toEqual([NOTICE_SHARED_JOB]);
    });
  });

  test("a push that waited behind the refused one still announces the approval", async () => {
    await onFakeClock(async () => {
      const p = await phone(0);
      p.run.mockImplementation(async () => {
        await sleep(1000);
        // Another device got the request meanwhile and asks the user.
        p.outcomes.set(job, wait);
        throw limited();
      });
      await Promise.all([p.send(job), p.send(job)]);
      expect(p.platform.optionsShown).toHaveLength(2);
      expect(p.texts()).toContain(JOB_NOTICES.postponed);
      expect(p.platform.optionsShown.at(-1)).toMatchObject({ data: { approvalFence: 1 } });
      expect(p.run).toHaveBeenCalledOnce();
    });
  });

  test("after a press it says that the decision was received, and the next push that it was applied", async () => {
    await onFakeClock(async () => {
      const p = await phone(0, { automatic: false, pressed: true });
      p.outcomes.set(job, wait);
      await p.sw.tick(account);
      await p.mailbox.submit(
        must(await p.mailbox.read({ account, device, job })),
        { action: "deny" },
        100,
      );
      const before = p.texts().length;
      p.run.mockRejectedValueOnce(limited());
      await p.send(job);
      expect(p.texts().slice(before)).toEqual([JOB_NOTICES.pressedPostponed]);
      expect(p.platform.optionsShown.at(-1)).toMatchObject({ silent: true });
      await p.send(job);
      expect(p.texts().slice(before)).toEqual([
        JOB_NOTICES.pressedPostponed,
        JOB_NOTICES.delivered,
      ]);
    });
  });
});

describe("t557: a finished request is not asked for again", () => {
  const entry = ["job-notification-cleanup", account, job];

  /** The log lists `job` as one that waits. `pass`: what a wake does after its own push. It counts the questions. */
  async function finishedRequest() {
    const r = await rig();
    const platform = notificationRig();
    r.outcome(finishedJob(job));
    const pass = async () => {
      r.inspect.mockClear();
      const sw = r.make(platform.restart());
      await sw.tick(account);
      await sw.cleanup();
      return r.inspect.mock.calls.length;
    };
    return { ...r, platform, pass };
  }

  test.each<[string, (r: Awaited<ReturnType<typeof finishedRequest>>) => Promise<unknown>]>([
    [
      "one of its notices stands",
      ({ platform }) => platform.notifier.show(jobNotice(account, job, deadline, false), "late"),
    ],
    [
      "its decision is not settled",
      ({ unsettled }) => Promise.resolve(unsettled.set(job, { record: { kind: "other" } })),
    ],
    [
      "its form is stored",
      ({ mailbox }) => mailbox.project(account, device, wait, pending, undefined, stop),
    ],
    [
      "the device was registered again",
      async ({ db }) => {
        const old: unknown = await rawGet(db, STORES.approvalMailbox, entry);
        await rawPut(db, STORES.approvalMailbox, entry, { ...(old as object), revision: 99 });
      },
    ],
    ["the notices cannot be listed", ({ platform }) => failList(platform)],
  ])("one look, and another one when %s", async (_reason, arrange) => {
    const r = await finishedRequest();
    expect([await r.pass(), await r.pass(), await r.pass()]).toEqual([1, 0, 0]);
    await arrange(r);
    expect(await r.pass()).toBe(1);
  });

  test.each<[string, (r: Awaited<ReturnType<typeof finishedRequest>>) => unknown]>([
    [
      "it still waits for the user",
      (r) => {
        r.outcome(wait);
      },
    ],
    [
      "the server has not ended it, although the time to answer is over",
      (r) => {
        r.outcome(wait);
        r.time(deadline);
      },
    ],
    [
      "the server names a state that this version does not know",
      (r) => {
        r.outcome({ ...finishedJob(job), state: "paused" } as unknown as JobOutcome);
      },
    ],
    [
      "the server does not know it",
      (r) => r.inspect.mockRejectedValue(new ApiFailure("not_found", 404)),
    ],
    ["its clean-up is not carried out", ({ platform }) => failList(platform)],
  ])("it stays in the round while %s", async (_reason, arrange) => {
    const r = await finishedRequest();
    await arrange(r);
    expect([await r.pass(), await r.pass(), await r.pass()]).toEqual([1, 1, 1]);
  });

  test("what is known about finished requests goes away again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const r = await finishedRequest();
      await r.pass();
      expect(await rawGet(r.db, STORES.approvalMailbox, entry)).toMatchObject({ done: true });
      vi.setSystemTime(Date.now() + 3 * 60 * 60 * 1000);
      await rawCommit(r.db, [STORES.approvalMailbox], (tx) => {
        recordCleanup(tx, { account, job: hex(11) });
      });
      await r.make(r.platform.restart()).cleanup();
      expect(await rawGet(r.db, STORES.approvalMailbox, entry)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

function failList({ current }: ReturnType<typeof notificationRig>): Promise<void> {
  current.mockRejectedValue(new Error("list unavailable"));
  return Promise.resolve();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Hold only the first session open at `gate` (the holder of the lock); later ones open at once. */
function holdFirst(gate: Promise<void>): () => Promise<void> {
  let held = false;
  return () => {
    if (held) return Promise.resolve();
    held = true;
    return gate;
  };
}

/** A SW global's scopes and one fake event: `ended` once every promise it was given has settled. */
function eventRig() {
  const waits: Promise<unknown>[] = [];
  const scopes = new EventScopes({
    run: crypto.randomUUID(),
    diagnostics: { local: () => {}, persist: () => Promise.resolve() },
    database: "rime",
  });
  const state = { ended: false };
  const event = {
    waitUntil(promise: Promise<unknown>) {
      waits.push(promise);
    },
  };
  const ending = async (): Promise<void> => {
    for (let seen = -1; seen !== waits.length;) {
      seen = waits.length;
      // oxlint-disable-next-line eslint/no-await-in-loop -- wait for what the settled work registered
      await Promise.allSettled(waits);
    }
    state.ended = true;
  };
  return { scopes, event, state, ending };
}
