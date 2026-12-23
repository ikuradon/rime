import { freshFactory, tab } from "../storage/test-support.ts";
/* oxlint-disable eslint/max-lines, typescript/no-unsafe-type-assertion, typescript/no-unsafe-assignment -- minimal verified-account and SW fixtures, and asymmetric matchers for the R1d-2 rows */
import type { JobOutcome } from "@rime/api-types";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  SHARED_APPROVAL_CHANNEL,
  SharedMailbox,
  type SharedApprovalRow,
} from "../worker/shared-mailbox.ts";
import { confirmUrl } from "./confirm-contract.ts";
import type { Account } from "./account-flow.ts";
import { pageDocument, type SurfaceHead } from "./approval-diagnostics.ts";
import {
  listenForSharedChanges,
  RETURN_WAIT_MS,
  wakeApproval,
  watchSharedApprovals,
} from "./shared-navigation.ts";

const account = "a".repeat(64);
const device = "b".repeat(64);
const job = "c".repeat(64);
const origin = "https://rime.example";

function row(id = job, deadline = 2000, fence = 1): SharedApprovalRow {
  return {
    account,
    device,
    job: id,
    fence,
    deadline,
    expiresAt: deadline,
    client: "d".repeat(64),
    digest: "e".repeat(64),
    display: { appName: "app", method: "connect" },
    phase: "ready",
  };
}

const urlOf = ({ job: id, deadline }: SharedApprovalRow) => confirmUrl(account, id, deadline);

function sendHint(
  transport: EventTarget | undefined,
  { accountId = account, jobId = job, source = null as object | null, trusted = true } = {},
): void {
  const event = new MessageEvent("message", {
    data: { type: "approval.changed", account: accountId, job: jobId },
  });
  Object.defineProperties(event, { isTrusted: { value: trusted }, source: { value: source } });
  transport?.dispatchEvent(event);
}

// oxlint-disable-next-line eslint/max-lines-per-function -- stub one browser and its verified account
function setup() {
  vi.useFakeTimers();
  let rows = [row()];
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const page = new EventTarget();
  const location = { origin, pathname: "/", search: "" };
  const postMessage = vi.fn<(hint: unknown) => void>();
  const controller = { scriptURL: `${origin}/service-worker.js`, postMessage };
  const serviceWorker = Object.assign(new EventTarget(), {
    controller,
    getRegistration: () => Promise.resolve({ scope: `${origin}/`, active: controller }),
  });
  const channels = new Map<string, EventTarget>();
  class Channel extends EventTarget {
    constructor(name: string) {
      super();
      channels.set(name, this);
    }
    close() {}
  }
  vi.stubGlobal("BroadcastChannel", Channel);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("location", location);
  vi.stubGlobal("navigator", { serviceWorker });
  vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
  vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
  const list = vi
    .spyOn(SharedMailbox.prototype, "list")
    .mockImplementation(() => Promise.resolve(rows));
  const read = vi
    .spyOn(SharedMailbox.prototype, "read")
    .mockImplementation(({ job: id }) => Promise.resolve(rows.find((r) => r.job === id)));
  const request = vi.fn<(_method: string, path: string) => Promise<JobOutcome>>((_method, path) => {
    const projected = rows.find((r) => path === `/v1/jobs/${r.job}/outcome`);
    if (projected === undefined) throw new Error("unexpected job");
    return Promise.resolve({
      state: "awaiting_approval",
      job_id: projected.job,
      approval: { fence: projected.fence, deadline: projected.deadline },
      session_applied: false,
    });
  });
  const navigate = vi.fn<(url: string) => void>((url) => {
    const target = new URL(url, origin);
    location.pathname = target.pathname;
    location.search = target.search;
  });
  const banner = vi.fn<(count: number, url: string | undefined, head?: SurfaceHead) => void>();
  const verified = {
    accountId: account,
    key: { publicKey: device },
    rt: { db: tab(freshFactory()) },
    api: { now: () => 1000, withSignal: () => ({ protocol: 2, request }) },
  } as unknown as Account;
  const start = () => watchSharedApprovals(verified, navigate, banner);
  const check = async () => {
    page.dispatchEvent(new Event("pageshow"));
    await vi.advanceTimersByTimeAsync(0);
  };
  return {
    doc,
    page,
    location,
    start,
    check,
    navigate,
    banner,
    request,
    list,
    read,
    serviceWorker,
    channels,
    controller,
    postMessage,
    verified,
    setRows: (next: SharedApprovalRow[]) => {
      rows = next;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("the return to the front offers the newest waiting request without replacing an open confirmation", async () => {
  const r = setup();
  const newest = row("f".repeat(64), 2100);
  r.setRows([row(), newest, { ...row("1".repeat(64), 1050), phase: "submitted" }]);
  r.doc.visibilityState = "hidden";
  const { stop } = r.start();
  await r.check();
  expect(r.list).not.toHaveBeenCalled();
  r.doc.visibilityState = "visible";
  r.doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(RETURN_WAIT_MS);
  const url = confirmUrl(account, newest.job, newest.deadline);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(url, "return");
  expect(r.banner).toHaveBeenLastCalledWith(2, url, { count: 2, job: newest.job, fence: 1 });
  expect(r.request).toHaveBeenCalledWith("GET", `/v1/jobs/${newest.job}/outcome`);
  await r.check();
  expect(r.navigate).toHaveBeenCalledOnce();
  stop();
});

test("each job fence auto-navigates once while the home banner remains available", async () => {
  const r = setup();
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(r.navigate).toHaveBeenCalledOnce();
  r.location.pathname = "/";
  await r.check();
  expect(r.navigate).toHaveBeenCalledOnce();
  expect(r.banner).toHaveBeenLastCalledWith(1, confirmUrl(account, job, 2000), {
    count: 1,
    job,
    fence: 1,
  });
  r.setRows([row(job, 1900, 2)]);
  await r.check();
  expect(r.navigate).toHaveBeenCalledTimes(2);
  r.location.pathname = "/";
  await r.check();
  expect(r.navigate).toHaveBeenCalledTimes(2);
  stop();
});

test("t556: going home leaves the waiting requests in the line, and only a new one opens by itself", async () => {
  const r = setup();
  const [older, newer, late] = [row(), row("f".repeat(64), 2100), row("9".repeat(64), 2200)];
  r.setRows([older, newer]);
  const watcher = r.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(urlOf(newer));
  r.location.pathname = "/";
  r.location.search = "";
  watcher.wentHome();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(r.navigate).toHaveBeenCalledOnce();
  expect(r.banner.mock.lastCall?.[0]).toBe(2);
  r.setRows([older, newer, late]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(r.navigate).toHaveBeenLastCalledWith(urlOf(late));
  // A tap on the notice of the one left in the line still opens it.
  r.location.pathname = "/";
  watcher.wentHome();
  r.doc.visibilityState = "hidden";
  r.doc.dispatchEvent(new Event("visibilitychange"));
  r.doc.visibilityState = "visible";
  r.doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(RETURN_WAIT_MS);
  expect(r.navigate).toHaveBeenLastCalledWith(urlOf(older), "return");
  expect(r.navigate).toHaveBeenCalledTimes(3);
  watcher.stop();
});

test("leaving a manually opened confirmation does not auto-navigate back to its fence", async () => {
  const r = setup();
  r.location.pathname = "/confirm";
  r.location.search = new URL(confirmUrl(account, job, 2000), origin).search;
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  r.location.pathname = "/";
  r.location.search = "";
  await vi.advanceTimersByTimeAsync(6000);
  expect(r.navigate).not.toHaveBeenCalled();
  expect(r.banner).toHaveBeenLastCalledWith(1, confirmUrl(account, job, 2000), {
    count: 1,
    job,
    fence: 1,
  });
  r.setRows([row(job, 1900, 2)]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(confirmUrl(account, job, 1900));
  stop();
});

test("an in-app confirmation visit between ticks marks only the job opened", async () => {
  const r = setup();
  const { stop, recordConfirmation } = r.start();
  const other = row("f".repeat(64), 2100);
  r.setRows([row(), other]);
  void recordConfirmation(new URL(confirmUrl(account, job, 2000), origin));
  await vi.advanceTimersByTimeAsync(5000);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(
    confirmUrl(account, other.job, other.deadline),
  );
  stop();
});

test.each(["/confirm", "/recover", "/join", "/devices", "/diagnostics", "/connect"])(
  "automatic navigation stays off on %s",
  async (pathname) => {
    const r = setup();
    r.location.pathname = pathname;
    const { stop } = r.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.navigate).not.toHaveBeenCalled();
    stop();
  },
);

test("a late approval offers a link without interrupting the clients editor", async () => {
  const r = setup();
  r.location.pathname = "/clients";
  r.setRows([]);
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  r.setRows([row()]);
  sendHint(r.channels.get(SHARED_APPROVAL_CHANNEL));
  await vi.advanceTimersByTimeAsync(10);
  expect(r.banner).toHaveBeenLastCalledWith(1, confirmUrl(account, job, 2000), {
    count: 1,
    job,
    fence: 1,
  });
  expect(r.navigate).not.toHaveBeenCalled();
  stop();
});

test("approval.changed only wakes the check for a trusted message from the expected worker", async () => {
  const r = setup();
  r.setRows([]);
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  r.list.mockClear();
  sendHint(r.serviceWorker, { source: r.controller, trusted: false });
  sendHint(r.serviceWorker, { source: r.controller, accountId: "f".repeat(64) });
  sendHint(r.serviceWorker, { source: {} });
  await vi.advanceTimersByTimeAsync(0);
  expect(r.list).not.toHaveBeenCalled();
  r.setRows([row()]);
  sendHint(r.serviceWorker, { source: r.controller });
  await vi.advanceTimersByTimeAsync(0);
  expect(r.navigate).toHaveBeenCalledOnce();
  stop();
});

test("a broadcast with empty origin wakes an idle foreground page for the same account", async () => {
  const r = setup();
  r.setRows([]);
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  r.setRows([row()]);
  const channel = r.channels.get(SHARED_APPROVAL_CHANNEL);
  sendHint(channel, { accountId: "f".repeat(64) });
  sendHint(channel, { trusted: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(r.navigate).not.toHaveBeenCalled();
  sendHint(channel);
  await vi.advanceTimersByTimeAsync(0);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(confirmUrl(account, job, 2000));
  stop();
});

test("a direct hint and a broadcast for the same approval navigate only once", async () => {
  const r = setup();
  r.setRows([]);
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  r.setRows([row()]);
  const channel = r.channels.get(SHARED_APPROVAL_CHANNEL);
  sendHint(r.serviceWorker, { source: r.controller });
  sendHint(channel);
  await vi.advanceTimersByTimeAsync(10);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(confirmUrl(account, job, 2000));
  r.location.pathname = "/";
  sendHint(channel);
  await vi.advanceTimersByTimeAsync(10);
  expect(r.navigate).toHaveBeenCalledOnce();
  stop();
});

test("an open confirmation ignores broadcasts for another job", () => {
  const r = setup();
  const refresh = vi.fn<() => void>();
  const stop = listenForSharedChanges(r.verified, refresh, job);
  const channel = r.channels.get(SHARED_APPROVAL_CHANNEL);
  sendHint(channel, { jobId: "f".repeat(64) });
  expect(refresh).not.toHaveBeenCalled();
  sendHint(channel);
  expect(refresh).toHaveBeenCalledOnce();
  stop();
});

function carriesQuestion(message: unknown): boolean {
  const sent = message as { type?: string; run_query?: string };
  return sent.type === "approval.tick" && sent.run_query !== undefined;
}
function failRegistration(r: ReturnType<typeof setup>): void {
  Object.assign(r.serviceWorker, { getRegistration: () => Promise.reject(new Error("x")) });
}
function otherScope(r: ReturnType<typeof setup>): void {
  Object.assign(r.serviceWorker, {
    getRegistration: () => Promise.resolve({ scope: `${origin}/other/`, active: r.controller }),
  });
}
function throwOnPost(r: ReturnType<typeof setup>): void {
  r.postMessage.mockImplementation(() => {
    throw new Error("post failed");
  });
}
function noChannel(): never {
  throw new Error("no channel");
}

test("t521: a tick waits for the worker that is taking over, and a decision does not", async () => {
  const r = setup();
  const next: { waiting: unknown } = { waiting: {} };
  Object.assign(r.serviceWorker, {
    getRegistration: () =>
      Promise.resolve({ scope: `${origin}/`, active: r.controller, installing: null, ...next }),
  });
  const watcher = r.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(r.postMessage).not.toHaveBeenCalled();
  await wakeApproval({ type: "approval.resume", account, job });
  expect(r.postMessage).toHaveBeenCalledExactlyOnceWith({ type: "approval.resume", account, job });
  next.waiting = null;
  r.serviceWorker.dispatchEvent(new Event("controllerchange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(r.postMessage).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "approval.tick", account }),
    expect.anything(),
  );
  watcher.stop();
});

// oxlint-disable-next-line eslint/max-lines-per-function -- one watcher's R1d-2 rows across its foreground intervals
test("R1d-2: discovery rows are written once per job fence and foreground, and the run query rides on wakes", async () => {
  const r = setup();
  r.location.pathname = "/clients";
  const local = vi.fn<(event: string, details?: Record<string, unknown>) => void>();
  const { stop } = watchSharedApprovals(r.verified, r.navigate, r.banner, {
    diagnostics: { local },
  });
  const rows = (event: string) =>
    local.mock.calls.filter(([name]) => name === event).map(([, details]) => details);
  const queries = () =>
    r.postMessage.mock.calls.filter(([message]) => carriesQuestion(message)).length;
  await vi.advanceTimersByTimeAsync(0);
  expect(rows("approval-watch-started")).toEqual([{ doc: pageDocument, state: "visible" }]);
  expect(rows("approval-found")).toEqual([{ job, fence: 1, trigger: "start", doc: pageDocument }]);
  // The start wake carries one query.
  expect(queries()).toBe(1);

  // The pending recheck (5 s) carries the query for the found job; later rechecks add nothing.
  await vi.advanceTimersByTimeAsync(5000);
  expect(queries()).toBe(2);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(queries()).toBe(2);
  sendHint(r.channels.get(SHARED_APPROVAL_CHANNEL));
  await vi.advanceTimersByTimeAsync(10);
  expect(rows("approval-found")).toHaveLength(1);
  expect(rows("approval-worker-run")).toEqual([
    {
      trigger: "start",
      doc: pageDocument,
      result: "timeout",
      durationMs: expect.any(Number),
    },
    {
      trigger: "timer",
      job,
      fence: 1,
      doc: pageDocument,
      result: "timeout",
      durationMs: expect.any(Number),
    },
  ]);

  // A new fence is a new discovery; its trigger is the signal that woke the read.
  r.setRows([row(job, 2000, 2)]);
  sendHint(r.channels.get(SHARED_APPROVAL_CHANNEL));
  await vi.advanceTimersByTimeAsync(10);
  expect(rows("approval-found").at(-1)).toEqual({
    job,
    fence: 2,
    trigger: "signal",
    doc: pageDocument,
  });

  // A hidden page ends the foreground interval: the return finds the same row again and asks again.
  r.doc.visibilityState = "hidden";
  r.doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(10);
  const before = queries();
  r.doc.visibilityState = "visible";
  r.doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(10);
  expect(rows("approval-found").at(-1)).toEqual({
    job,
    fence: 2,
    trigger: "visible",
    doc: pageDocument,
  });
  expect(queries()).toBe(before + 1);
  expect(JSON.stringify(local.mock.calls)).not.toContain(origin);
  expect(JSON.stringify(local.mock.calls)).not.toContain(account);
  stop();
});

test("R1d-2: an empty mailbox read writes no discovery row however often it runs", async () => {
  const r = setup();
  r.setRows([]);
  const local = vi.fn<(event: string, details?: Record<string, unknown>) => void>();
  const { stop } = watchSharedApprovals(r.verified, r.navigate, r.banner, {
    diagnostics: { local },
  });
  await vi.advanceTimersByTimeAsync(0);
  // oxlint-disable-next-line eslint/no-await-in-loop -- each wake runs after the previous read settles
  for (let i = 0; i < 5; ++i) await r.check();
  sendHint(r.channels.get(SHARED_APPROVAL_CHANNEL));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(local.mock.calls.map(([event]) => event).toSorted()).toEqual([
    "approval-watch-started",
    // One query each for the start and the five pageshow wakes; each times out.
    ...Array.from({ length: 6 }, () => "approval-worker-run"),
  ]);
  stop();
});

// 直し 1（t339 の 1）: the run query only rides on a tick that is actually sent.
test.each([
  ["the registration lookup fails", failRegistration],
  ["the registration scope differs", otherScope],
  ["posting throws", throwOnPost],
] as const)(
  "R1d-2: when %s, no diagnostic-only message is posted and the read goes on",
  async (_label, failure) => {
    const r = setup();
    failure(r);
    const local = vi.fn<(event: string, details?: Record<string, unknown>) => void>();
    const { stop } = watchSharedApprovals(r.verified, r.navigate, r.banner, {
      diagnostics: { local },
    });
    await vi.advanceTimersByTimeAsync(0);
    const types = r.postMessage.mock.calls.map(([message]) => (message as { type?: string }).type);
    expect(types.filter((type) => type !== "approval.tick")).toEqual([]);
    expect(r.list).toHaveBeenCalled();
    expect(r.banner).toHaveBeenLastCalledWith(1, confirmUrl(account, job, 2000), {
      count: 1,
      job,
      fence: 1,
    });
    stop();
  },
);

// 直し 1（t339 の 2）: a failing diagnostic channel does not skip the same round's read.
test("R1d-2: a MessageChannel that cannot be created leaves the tick, the read and the banner", async () => {
  const r = setup();
  vi.stubGlobal("MessageChannel", noChannel);
  const local = vi.fn<(event: string, details?: Record<string, unknown>) => void>();
  const { stop } = watchSharedApprovals(r.verified, r.navigate, r.banner, {
    diagnostics: { local },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(r.postMessage.mock.calls.map(([message]) => message)).toContainEqual({
    type: "approval.tick",
    account,
  });
  expect(r.list).toHaveBeenCalled();
  expect(r.banner).toHaveBeenLastCalledWith(1, confirmUrl(account, job, 2000), {
    count: 1,
    job,
    fence: 1,
  });
  expect(r.navigate).toHaveBeenCalledOnce();
  stop();
});

// R1d-2 body (docs/r1d2-plan.md 1): the foreground period reads the mailbox without any hint.
function wakes(r: ReturnType<typeof setup>): number {
  return r.postMessage.mock.calls.filter(
    ([message]) => (message as { type?: string }).type === "approval.tick",
  ).length;
}

test("R1d-2 body: an empty foreground reads every 2 s without a worker wake or a server request, and a saved approval with no hint is found and opened", async () => {
  const r = setup();
  r.setRows([]);
  const local = vi.fn<(event: string, details?: Record<string, unknown>) => void>();
  const { stop } = watchSharedApprovals(r.verified, r.navigate, r.banner, {
    diagnostics: { local },
  });
  await vi.advanceTimersByTimeAsync(0);
  const ticks = wakes(r);
  const reads = r.list.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  // At most 30 reads a minute, and nothing else: no tick, no outcome, no row.
  expect(r.list.mock.calls.length - reads).toBe(30);
  expect(wakes(r)).toBe(ticks);
  expect(r.request).not.toHaveBeenCalled();
  expect(local.mock.calls.map(([event]) => event)).not.toContain("approval-found");
  // The worker saved a ready form but its hints never arrived (iPhone, 12/01).
  r.setRows([row()]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(confirmUrl(account, job, 2000));
  expect(r.request).toHaveBeenCalledOnce();
  expect(wakes(r)).toBe(ticks);
  expect(local.mock.calls.find(([event]) => event === "approval-found")?.[1]).toEqual({
    job,
    fence: 1,
    trigger: "timer",
    doc: pageDocument,
  });
  stop();
});

test("R1d-2 body: on another screen the period offers the banner only; the first tick after the discovery is the pending recheck about 5 s later", async () => {
  const r = setup();
  r.location.pathname = "/clients";
  r.setRows([]);
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  const ticks = wakes(r);
  r.setRows([row()]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(r.banner).toHaveBeenLastCalledWith(1, confirmUrl(account, job, 2000), {
    count: 1,
    job,
    fence: 1,
  });
  expect(r.navigate).not.toHaveBeenCalled();
  // The discovery checks the outcome once and sends no tick of its own.
  expect(r.request).toHaveBeenCalledOnce();
  expect(wakes(r)).toBe(ticks);
  await vi.advanceTimersByTimeAsync(4999);
  expect(wakes(r)).toBe(ticks);
  await vi.advanceTimersByTimeAsync(1);
  expect(wakes(r)).toBe(ticks + 1);
  // Repeated reads of the same row neither redraw the banner nor ask again outside that recheck.
  const banners = r.banner.mock.calls.length;
  const requests = r.request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(4000);
  expect(r.banner.mock.calls.length).toBe(banners);
  expect(r.request.mock.calls.length).toBe(requests);
  // A row that went away (submitted elsewhere) leaves the count at the next read.
  r.setRows([{ ...row(), phase: "submitted" }]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(r.banner.mock.lastCall?.[0]).toBe(0);
  expect(r.banner.mock.lastCall?.[1]).toBeUndefined();
  stop();
});

type Lifecycle = (r: ReturnType<typeof setup>) => void;
const hideDocument: Lifecycle = (r) => {
  r.doc.visibilityState = "hidden";
  r.doc.dispatchEvent(new Event("visibilitychange"));
};
const showDocument: Lifecycle = (r) => {
  r.doc.visibilityState = "visible";
  r.doc.dispatchEvent(new Event("visibilitychange"));
};
test.each([
  ["hidden", hideDocument, showDocument],
  [
    "pagehide",
    (r: ReturnType<typeof setup>) => r.page.dispatchEvent(new Event("pagehide")),
    (r: ReturnType<typeof setup>) => r.page.dispatchEvent(new Event("pageshow")),
  ],
  [
    "freeze",
    (r: ReturnType<typeof setup>) => r.doc.dispatchEvent(new Event("freeze")),
    (r: ReturnType<typeof setup>) => r.doc.dispatchEvent(new Event("resume")),
  ],
] as const)(
  "R1d-2 body: %s stops the period; the return reads at once",
  async (_label, leave, back) => {
    const r = setup();
    r.setRows([]);
    const { stop } = r.start();
    await vi.advanceTimersByTimeAsync(0);
    leave(r);
    await vi.advanceTimersByTimeAsync(0);
    const reads = r.list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.list.mock.calls.length).toBe(reads);
    back(r);
    await vi.advanceTimersByTimeAsync(0);
    expect(r.list.mock.calls.length).toBe(reads + 1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.list.mock.calls.length).toBe(reads + 2);
    stop();
  },
);

test("R1d-2 body: a read that started before the page was hidden is neither shown nor followed", async () => {
  const r = setup();
  r.setRows([]);
  const local = vi.fn<(event: string, details?: Record<string, unknown>) => void>();
  const { stop } = watchSharedApprovals(r.verified, r.navigate, r.banner, {
    diagnostics: { local },
  });
  await vi.advanceTimersByTimeAsync(0);
  const late = Promise.withResolvers<SharedApprovalRow[]>();
  r.list.mockImplementationOnce(() => late.promise);
  await vi.advanceTimersByTimeAsync(2000);
  r.doc.visibilityState = "hidden";
  r.doc.dispatchEvent(new Event("visibilitychange"));
  late.resolve([row()]);
  await vi.advanceTimersByTimeAsync(0);
  expect(r.banner).not.toHaveBeenCalledWith(1, expect.anything(), expect.anything());
  expect(r.navigate).not.toHaveBeenCalled();
  expect(local.mock.calls.map(([event]) => event)).not.toContain("approval-found");
  // Back in the foreground, the new read finds it.
  r.setRows([row()]);
  r.doc.visibilityState = "visible";
  r.doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(RETURN_WAIT_MS);
  expect(r.navigate).toHaveBeenCalledOnce();
  expect(local.mock.calls.find(([event]) => event === "approval-found")?.[1]).toMatchObject({
    trigger: "visible",
  });
  stop();
});

test("R1d-2 body: focus and resume only read; neither wakes the worker nor asks again for a known approval", async () => {
  const r = setup();
  r.location.pathname = "/clients";
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  const ticks = wakes(r);
  const requests = r.request.mock.calls.length;
  const reads = r.list.mock.calls.length;
  r.page.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
  r.doc.dispatchEvent(new Event("resume"));
  await vi.advanceTimersByTimeAsync(0);
  expect(r.list.mock.calls.length).toBe(reads + 2);
  expect(wakes(r)).toBe(ticks);
  expect(r.request.mock.calls.length).toBe(requests);
  // A new fence found by focus is checked once, still without a tick.
  r.setRows([row(job, 2000, 2)]);
  r.page.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
  expect(r.request.mock.calls.length).toBe(requests + 1);
  expect(wakes(r)).toBe(ticks);
  stop();
});

test("R1d-2 body: failed reads wait 5, 10 and 15 s and keep the last count; a success returns to 2 s", async () => {
  const r = setup();
  r.location.pathname = "/clients";
  // An outcome that no longer matches leaves no pending recheck: only the period reads.
  r.request.mockImplementation(() =>
    Promise.resolve({ state: "completed", job_id: job, session_applied: false } as JobOutcome),
  );
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(r.banner).toHaveBeenLastCalledWith(1, expect.any(String), expect.anything());
  const banners = r.banner.mock.calls.length;
  r.list.mockImplementation(() => Promise.reject(new Error("blocked")));
  const at = (): number => r.list.mock.calls.length;
  await vi.advanceTimersByTimeAsync(2000);
  const first = at();
  for (const wait of [5000, 10_000, 15_000, 15_000]) {
    const before = at();
    // oxlint-disable-next-line eslint/no-await-in-loop -- each wait follows the previous failure
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(at()).toBe(before);
    // oxlint-disable-next-line eslint/no-await-in-loop -- as above
    await vi.advanceTimersByTimeAsync(1);
    expect(at()).toBe(before + 1);
  }
  expect(at()).toBeGreaterThan(first);
  // A failed read is not "0 waiting".
  expect(r.banner.mock.calls.length).toBe(banners);
  r.list.mockImplementation(() => Promise.resolve([]));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(r.banner.mock.lastCall?.[0]).toBe(0);
  expect(r.banner.mock.lastCall?.[1]).toBeUndefined();
  const settled = at();
  await vi.advanceTimersByTimeAsync(2000);
  expect(at()).toBe(settled + 1);
  stop();
});

test("R1d-2 body: triggers during a read fold into one follow-up read, which wakes only if one of them wakes", async () => {
  const r = setup();
  r.setRows([]);
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  const ticks = wakes(r);
  const slow = Promise.withResolvers<SharedApprovalRow[]>();
  r.list.mockImplementationOnce(() => slow.promise);
  r.page.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
  const reads = r.list.mock.calls.length;
  r.page.dispatchEvent(new Event("focus"));
  r.doc.dispatchEvent(new Event("resume"));
  sendHint(r.channels.get(SHARED_APPROVAL_CHANNEL));
  await vi.advanceTimersByTimeAsync(0);
  expect(r.list.mock.calls.length).toBe(reads);
  slow.resolve([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(r.list.mock.calls.length).toBe(reads + 1);
  expect(wakes(r)).toBe(ticks);
  // A pageshow among them makes the one follow-up a waking check.
  const slower = Promise.withResolvers<SharedApprovalRow[]>();
  r.list.mockImplementationOnce(() => slower.promise);
  r.page.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
  r.page.dispatchEvent(new Event("focus"));
  r.page.dispatchEvent(new Event("pageshow"));
  slower.resolve([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(r.list.mock.calls.length).toBe(reads + 3);
  expect(wakes(r)).toBe(ticks + 1);
  stop();
});

test("R1d-2 body: a held sheet gets the count without navigation; two watchers that share one location navigate once", async () => {
  const r = setup();
  r.setRows([]);
  let holding = true;
  const first = watchSharedApprovals(r.verified, r.navigate, r.banner, { held: () => holding });
  const second = watchSharedApprovals(r.verified, r.navigate, r.banner, { held: () => holding });
  await vi.advanceTimersByTimeAsync(0);
  r.setRows([row()]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(r.navigate).not.toHaveBeenCalled();
  expect(r.banner).toHaveBeenLastCalledWith(1, confirmUrl(account, job, 2000), {
    count: 1,
    job,
    fence: 1,
  });
  holding = false;
  first.recheck();
  second.recheck();
  await vi.advanceTimersByTimeAsync(0);
  // Both share this stub's location: the first moves it to /confirm, so the second stays. Two real windows each
  // navigate once (`e2e/approval-poll.spec.ts`); the decision stays single in the confirmation and its save.
  expect(r.navigate).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(r.navigate).toHaveBeenCalledOnce();
  first.stop();
  second.stop();
});

// 直し 1（t365）
test.each([
  "/history",
  "/settings",
  "/settings/notifications",
  "/settings/transfer",
  "/ui-harness",
])("R1d-2 fix 1: automatic navigation is for home only; %s gets the banner", async (pathname) => {
  const r = setup();
  r.location.pathname = pathname;
  r.setRows([]);
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  r.setRows([row()]);
  await vi.advanceTimersByTimeAsync(2000);
  sendHint(r.channels.get(SHARED_APPROVAL_CHANNEL));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(r.navigate).not.toHaveBeenCalled();
  expect(r.banner).toHaveBeenLastCalledWith(1, confirmUrl(account, job, 2000), {
    count: 1,
    job,
    fence: 1,
  });
  stop();
});

test.each([
  [
    "freeze",
    (r: ReturnType<typeof setup>) => r.doc.dispatchEvent(new Event("freeze")),
    (r: ReturnType<typeof setup>) => r.doc.dispatchEvent(new Event("resume")),
  ],
  [
    "pagehide",
    (r: ReturnType<typeof setup>) => r.page.dispatchEvent(new Event("pagehide")),
    (r: ReturnType<typeof setup>) => r.page.dispatchEvent(new Event("pageshow")),
  ],
] as const)(
  "R1d-2 fix 2: a read that settles after %s while still visible sets no clock until the return",
  async (_label, leave, back) => {
    const r = setup();
    r.setRows([]);
    const { stop } = r.start();
    await vi.advanceTimersByTimeAsync(0);
    const late = Promise.withResolvers<SharedApprovalRow[]>();
    r.list.mockImplementationOnce(() => late.promise);
    await vi.advanceTimersByTimeAsync(2000);
    const reads = r.list.mock.calls.length;
    leave(r);
    late.resolve([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.list.mock.calls.length).toBe(reads);
    // Triggers that only read stay off while stopped.
    r.page.dispatchEvent(new Event("focus"));
    sendHint(r.channels.get(SHARED_APPROVAL_CHANNEL));
    await vi.advanceTimersByTimeAsync(0);
    expect(r.list.mock.calls.length).toBe(reads);
    back(r);
    await vi.advanceTimersByTimeAsync(0);
    expect(r.list.mock.calls.length).toBe(reads + 1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.list.mock.calls.length).toBe(reads + 2);
    stop();
  },
);

test("R1d-2 fix 3: no landing when the deadline passes during the last mailbox read", async () => {
  const r = setup();
  let now = 1000;
  Object.assign(r.verified.api, { now: () => now });
  r.setRows([]);
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  r.setRows([row(job, 2000)]);
  r.read.mockImplementation(() => {
    now = 2001;
    return Promise.resolve(row(job, 2000));
  });
  await vi.advanceTimersByTimeAsync(2000);
  expect(r.read).toHaveBeenCalled();
  expect(r.navigate).not.toHaveBeenCalled();
  stop();
});

// 直し 2（t365-2 の 3）
test.each([
  ["freeze", (r: ReturnType<typeof setup>) => r.doc.dispatchEvent(new Event("freeze"))],
  ["pagehide", (r: ReturnType<typeof setup>) => r.page.dispatchEvent(new Event("pagehide"))],
  [
    "hidden",
    (r: ReturnType<typeof setup>) => {
      r.doc.visibilityState = "hidden";
      r.doc.dispatchEvent(new Event("visibilitychange"));
    },
  ],
] as const)(
  "R1d-2 fix 2/3: a worker lookup that settles after %s sends no tick and reads nothing",
  async (_label, leave) => {
    const r = setup();
    const lookup = Promise.withResolvers<{ scope: string; active: typeof r.controller }>();
    Object.assign(r.serviceWorker, { getRegistration: () => lookup.promise });
    const { stop } = r.start();
    await vi.advanceTimersByTimeAsync(0);
    leave(r);
    lookup.resolve({ scope: `${origin}/`, active: r.controller });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(wakes(r)).toBe(0);
    expect(r.list).not.toHaveBeenCalled();
    stop();
  },
);

test("t542: a mailbox that does not answer takes the old number and request back until a read succeeds", async () => {
  const r = setup();
  r.location.pathname = "/history";
  const stalled = vi.fn<(now: boolean) => void>();
  const waiting = vi.fn<(rows: readonly unknown[]) => void>();
  const { stop } = watchSharedApprovals(r.verified, r.navigate, r.banner, { stalled, waiting });
  await vi.advanceTimersByTimeAsync(0);
  expect(r.banner.mock.lastCall?.slice(0, 2)).toEqual([1, confirmUrl(account, job, 2000)]);

  r.list.mockImplementation(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(4500);
  expect(stalled).toHaveBeenLastCalledWith(true);
  expect(r.banner.mock.lastCall?.slice(0, 2)).toEqual([0, undefined]);
  expect(waiting).toHaveBeenLastCalledWith([]);

  // The same request again: it is shown again, although nothing about it changed.
  r.list.mockImplementation(() => Promise.resolve([row()]));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(stalled).toHaveBeenLastCalledWith(false);
  expect(r.banner.mock.lastCall?.slice(0, 2)).toEqual([1, confirmUrl(account, job, 2000)]);
  stop();
});
