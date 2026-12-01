/* oxlint-disable typescript/no-unsafe-type-assertion -- minimal verified-account and SW fixtures */
// シートの開閉と承認の自動遷移（docs/ui-sheets.md 3.4、6.3 の自動遷移の (a)〜(d)）。
// 既存の shared-navigation.spec.ts は変えずに、止める間（held）と見直し（recheck）をここで確かめる。
import type { JobOutcome } from "@rime/api-types";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { freshFactory, tab } from "../storage/test-support.ts";
import { SharedMailbox, type SharedApprovalRow } from "../worker/shared-mailbox.ts";
import type { Account } from "./account-flow.ts";
import type { SurfaceHead } from "./approval-diagnostics.ts";
import { confirmUrl } from "./confirm-contract.ts";
import { watchSharedApprovals } from "./shared-navigation.ts";
import {
  autoNavigationHeld,
  holdAutoNavigation,
  onAutoNavigationRelease,
} from "./sheet/auto-navigation.svelte.ts";

const account = "a".repeat(64);
const device = "b".repeat(64);
const job = "c".repeat(64);
const origin = "https://rime.example";
const url = confirmUrl(account, job, 2000);

function row(): SharedApprovalRow {
  return {
    account,
    device,
    job,
    fence: 1,
    deadline: 2000,
    expiresAt: 2000,
    client: "d".repeat(64),
    digest: "e".repeat(64),
    display: { appName: "app", method: "connect" },
    phase: "ready",
  };
}

function outcome(): JobOutcome {
  return {
    state: "awaiting_approval",
    job_id: job,
    approval: { fence: 1, deadline: 2000 },
    session_applied: false,
  };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- stub one browser and its verified account
function setup() {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const page = new EventTarget();
  const location = { origin, pathname: "/", search: "" };
  const controller = {
    scriptURL: `${origin}/service-worker.js`,
    postMessage: vi.fn<(hint: unknown) => void>(),
  };
  const serviceWorker = Object.assign(new EventTarget(), {
    controller,
    getRegistration: () => Promise.resolve({ scope: `${origin}/`, active: controller }),
  });
  class Channel extends EventTarget {
    close() {}
  }
  vi.stubGlobal("BroadcastChannel", Channel);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("location", location);
  vi.stubGlobal("navigator", { serviceWorker });
  vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
  vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
  vi.spyOn(SharedMailbox.prototype, "list").mockImplementation(() => Promise.resolve([row()]));
  vi.spyOn(SharedMailbox.prototype, "read").mockImplementation(() => Promise.resolve(row()));
  let gate: Promise<void> | undefined;
  const request = vi.fn<() => Promise<JobOutcome>>(async () => {
    await gate;
    return outcome();
  });
  const navigate = vi.fn<(target: string) => void>((target) => {
    const next = new URL(target, origin);
    location.pathname = next.pathname;
    location.search = next.search;
  });
  const banner = vi.fn<(count: number, target: string | undefined, head?: SurfaceHead) => void>();
  const verified = {
    accountId: account,
    key: { publicKey: device },
    rt: { db: tab(freshFactory()) },
    api: { now: () => 1000, withSignal: () => ({ protocol: 2, request }) },
  } as unknown as Account;
  // +layout.svelte と同じ配線: 止める間を読み、最後の止めが外れたら見直す。
  const watcher = watchSharedApprovals(verified, navigate, banner, { held: autoNavigationHeld });
  const stopRelease = onAutoNavigationRelease(() => {
    watcher.recheck();
  });
  let open: (() => void) | undefined;
  return {
    navigate,
    banner,
    request,
    watcher,
    /** 照合（outcome の取得）を、返事を待たせる。 */
    pause: () => {
      gate = new Promise((resolve) => {
        open = resolve;
      });
    },
    resume: () => {
      open?.();
      gate = undefined;
    },
    stop: () => {
      stopRelease();
      watcher.stop();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("(a)(c) while a sheet holds, the banner updates without navigating; releasing rechecks at once", async () => {
  const release = holdAutoNavigation();
  const r = setup();
  await vi.advanceTimersByTimeAsync(0);
  expect(r.banner).toHaveBeenLastCalledWith(1, url, { count: 1, job, fence: 1 });
  expect(r.navigate).not.toHaveBeenCalled();
  // 外の出来事（push・visibilitychange・時計）が無いまま閉じる確定。
  const calls = r.request.mock.calls.length;
  release();
  expect(autoNavigationHeld()).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(r.request.mock.calls.length).toBeGreaterThan(calls);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(url);
  r.stop();
});

test("(b) a sheet opened and closed during the check navigates once, after it closes", async () => {
  const r = setup();
  r.pause();
  await vi.advanceTimersByTimeAsync(0);
  const release = holdAutoNavigation();
  release();
  r.resume();
  await vi.advanceTimersByTimeAsync(0);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(url);
  r.stop();
});

test("(d) a hold that starts while the outcome is in flight (a refused back being restacked) prevents navigation", async () => {
  const r = setup();
  r.pause();
  await vi.advanceTimersByTimeAsync(0);
  expect(r.request).toHaveBeenCalledOnce();
  const release = holdAutoNavigation();
  r.resume();
  await vi.advanceTimersByTimeAsync(0);
  expect(r.navigate).not.toHaveBeenCalled();
  // 止めている間は、時計で見直しても移らない。
  await vi.advanceTimersByTimeAsync(6000);
  expect(r.navigate).not.toHaveBeenCalled();
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(url);
  r.stop();
});

test("nested holds release only when the last one goes, and a stopped watcher ignores recheck", async () => {
  const first = holdAutoNavigation();
  const second = holdAutoNavigation();
  const r = setup();
  await vi.advanceTimersByTimeAsync(0);
  first();
  first();
  await vi.advanceTimersByTimeAsync(0);
  expect(autoNavigationHeld()).toBe(true);
  expect(r.navigate).not.toHaveBeenCalled();
  r.watcher.stop();
  second();
  await vi.advanceTimersByTimeAsync(0);
  expect(r.navigate).not.toHaveBeenCalled();
  r.stop();
});
