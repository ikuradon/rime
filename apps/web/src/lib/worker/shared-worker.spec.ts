/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, import/max-dependencies, typescript/no-unsafe-type-assertion -- share the logged SW and mailbox fixture */
// oxlint-disable vitest/no-conditional-in-test -- fail explicitly when an expected form is missing
import type { JobOutcome } from "@rime/api-types";
import { expect, test, vi } from "vite-plus/test";
import { ApiFailure } from "../api/index.ts";
import type { PushResult } from "../signer/index.ts";
import type { Jobs } from "../signer/jobs.ts";
import type { PermissionLog, PermissionSnapshot } from "../sync/types.ts";
import type { ApprovalPending } from "../sync/shared-types.ts";
import { approvalKey, emptySharedState } from "../sync/shared-state.ts";
import { displayHash } from "../sync/shared-wire.ts";
import { STORES } from "../storage/index.ts";
import { commit } from "../storage/db.ts";
import { freshFactory, hex, tab } from "../storage/test-support.ts";
import { SharedLocks } from "./handoff-e2e-locks.ts";
import { SharedMailbox, clearSharedMailboxIn } from "./shared-mailbox.ts";
import { SharedWorker } from "./shared-worker.ts";
import type { NotificationCleanup } from "./notification-cleanup.ts";
import { jobLockName } from "../ui/confirm-contract.ts";
import { jobTag, NOTICE_ASK, NOTICE_JOB, type NoticeSpec } from "./notice.ts";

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
const noOp = () => Promise.resolve();

function rig() {
  const db = tab(freshFactory());
  const mailbox = new SharedMailbox(db);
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
  let narrowing = 0;
  let now = 100;
  const run = vi.fn<() => Promise<PushResult>>(() => Promise.resolve({ kind: "ignored" }));
  const show = vi.fn<(spec: NoticeSpec, instance?: string) => Promise<void>>(noOp);
  const close = vi.fn<(tag: string, instance: string) => Promise<void>>(noOp);
  const current = vi.fn<NotificationCleanup["current"]>(() => Promise.resolve([]));
  const closeCurrent = vi.fn<typeof noOp>(noOp);
  const changed = vi.fn<typeof noOp>(noOp);
  const report = vi.fn<(where: string, error: unknown) => void>();
  const inspect = vi.fn<() => Promise<JobOutcome>>(() => Promise.resolve(outcome));
  const written = vi.fn<NonNullable<PermissionLog["appendApproval"]>>((_snapshot, record) => {
    if (record.kind !== "approval_choice") throw new Error("unexpected draft");
    shared.choices.set(key, { author: device, originSeq: 2, createdAt: 100, record });
    return Promise.resolve({ result: "appended", seq: 2 });
  });
  const catchUp: PermissionLog["catchUp"] = () =>
    Promise.resolve({
      result: "current",
      snapshot: {
        shared,
        members: [device],
        lastNarrowing: () => narrowing,
        pending: new Map(),
      } as unknown as PermissionSnapshot,
    });
  const make = () =>
    new SharedWorker({
      db,
      locks,
      changed,
      report,
      syncClock: () => Promise.resolve(true),
      notifier: {
        current,
        show,
        close,
        closeCurrent,
      } as unknown as NotificationCleanup,
      open: () =>
        Promise.resolve({
          account,
          device,
          jobs: { api: { now: () => now }, outcome: inspect } as unknown as Jobs,
          log: { catchUp, appendApproval: written } as unknown as PermissionLog,
          run,
          close() {},
        }),
    });
  return {
    db,
    mailbox,
    locks,
    run,
    show,
    close,
    closeCurrent,
    changed,
    report,
    inspect,
    written,
    current,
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
  };
}

test("R2: a previously projected wait still gets an approval notice, only once after dismissal", async () => {
  const r = rig();
  await r.mailbox.project(account, device, wait, pending, undefined, stop);
  await r.make().push(push);
  expect(r.show.mock.calls.map(([spec]) => spec.options.body)).toEqual([
    NOTICE_JOB,
    "04040404…040404 · 接続の承認が必要です",
  ]);
  expect(r.show.mock.calls[1]?.[0].options).toMatchObject({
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
    NOTICE_JOB,
    "04040404…040404 · 接続の承認が必要です",
    NOTICE_JOB,
  ]);
});

test("R2: a push waits briefly for the job lock and publishes the approval notice", async () => {
  const r = rig();
  const release = Promise.withResolvers<void>();
  const general = Promise.withResolvers<void>();
  const locked = r.locks.request(
    jobLockName(account, job),
    { ifAvailable: true },
    () => release.promise,
  );
  r.close.mockImplementationOnce(() => {
    general.resolve();
    return noOp();
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const delivery = r.make().push(push);
    await general.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(r.inspect).not.toHaveBeenCalled();
    release.resolve();
    await locked;
    await vi.advanceTimersByTimeAsync(100);
    await delivery;
    expect(r.show.mock.calls[1]?.[0].options).toMatchObject({ requireInteraction: true });
  } finally {
    vi.useRealTimers();
  }
});

test("a late push restores a still-visible approval with the same tag and no renotify", async () => {
  const r = rig();
  const sw = r.make();
  await sw.tick(account);
  const tag = jobTag(account, job);
  r.current.mockResolvedValueOnce([{ tag, data: { approvalFence: 1 }, close() {} }]);
  await sw.push(push);
  expect(r.show).toHaveBeenCalledTimes(3);
  expect(r.show.mock.lastCall?.[0].options).toMatchObject({
    tag,
    renotify: false,
    data: { approvalFence: 1 },
  });
});

test("a tick retries a failed approval display and uses generic text when details are off", async () => {
  const r = rig();
  await commit(r.db, [STORES.meta], (tx) => {
    tx.objectStore(STORES.meta).put({ details: false }, "notification_settings");
  });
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
  const r = rig();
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

test("R5: a stalled getNotifications cannot postpone the first display past 250 ms", async () => {
  const r = rig();
  r.current.mockReturnValueOnce(Promise.withResolvers<[]>().promise);
  r.outcome({ job_id: job, state: "open", session_applied: false });
  vi.useFakeTimers();
  try {
    const delivery = r.make().push(push);
    await vi.advanceTimersByTimeAsync(249);
    expect(r.show).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await delivery;
    expect(r.show.mock.lastCall?.[0].options.body).toBe(NOTICE_JOB);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  { enabled: false, details: true, sameEvent: true, body: undefined },
  { enabled: true, details: true, sameEvent: false, body: undefined },
  { enabled: true, details: false, sameEvent: true, body: "要求を自動処理しました" },
  { enabled: true, details: true, sameEvent: true, body: "safe · 署名を自動処理しました" },
])(
  "automatic notification honors settings and the selected response ($enabled, $details, $sameEvent)",
  async ({ enabled, details, sameEvent, body }) => {
    const r = rig();
    const eventId = hex(7);
    await commit(r.db, [STORES.meta], (tx) => {
      tx.objectStore(STORES.meta).put({ automatic: enabled, details }, "notification_settings");
    });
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
      display: { appName: "safe", method: "sign_event" },
    });
    await r.make().push(push);
    expect(r.show).toHaveBeenCalledTimes(body === undefined ? 1 : 2);
    expect(r.show.mock.lastCall?.[0].options).toMatchObject(
      body === undefined
        ? { body: NOTICE_JOB }
        : { body, renotify: false, tag: jobTag(account, job) },
    );
  },
);

test("R6: behind refreshes the snapshot and retries the submitted choice once", async () => {
  const r = rig();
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
  const r = rig();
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
  const r = rig();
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

test("U6/U10: after a restarted worker reads the stored decision, it publishes once and resumes", async () => {
  const r = rig();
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
  const r = rig();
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
  const r = rig();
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
    const r = rig();
    const sw = r.make();
    await sw.push(push);
    expect(r.show).toHaveBeenCalledTimes(2);
    r.outcome({ state, job_id: job, session_applied: false });
    r.time(deadline);
    await sw.push(push);
    expect(r.show).toHaveBeenCalledTimes(3);
    expect(r.closeCurrent).toHaveBeenCalledOnce();
    expect(r.run).not.toHaveBeenCalled();
    expect(await r.mailbox.list(account, device)).toEqual([]);
  },
);

test("U8/U13: approval submit rejects a changed display digest, wrong fence or elapsed deadline", async () => {
  const r = rig();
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
  const r = rig();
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
  const r = rig();
  const other = hex(33);
  await r.mailbox.project(account, device, wait, pending, undefined, stop);
  await r.mailbox.project(account, other, wait, pending, undefined, stop);
  const origin = "https://rime.example";
  await commit(r.db, [STORES.approvalMailbox, STORES.permissionLog], (tx) => {
    clearSharedMailboxIn(tx, account, device);
    tx.objectStore(STORES.permissionLog).put(true, [origin, account, device, "revoked"]);
  });
  await expect(
    r.mailbox.project(account, device, wait, pending, undefined, stop, origin),
  ).resolves.toBe(false);
  expect(await r.mailbox.list(account, device)).toHaveLength(0);
  expect(await r.mailbox.list(account, other)).toHaveLength(1);
});

test("U14: a response that lands after the lock is released cannot claim or publish a form", async () => {
  const r = rig();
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
