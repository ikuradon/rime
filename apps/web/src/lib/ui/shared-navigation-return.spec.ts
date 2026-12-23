/* oxlint-disable typescript/no-unsafe-type-assertion -- minimal verified-account and SW fixtures */
// t541: Rime comes to the front and iOS does not deliver the address of the tapped notice (docs/ui-sheets.md 3.4).
// The journey with the real server is `e2e-i6/return-landing.spec.mjs`; the page's own guards are in `e2e`.
import type { JobOutcome } from "@rime/api-types";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { freshFactory, tab } from "../storage/test-support.ts";
import { SharedMailbox, type SharedApprovalRow } from "../worker/shared-mailbox.ts";
import type { Account } from "./account-flow.ts";
import { confirmUrl } from "./confirm-contract.ts";
import { RETURN_WAIT_MS, watchSharedApprovals } from "./shared-navigation.ts";

const account = "a".repeat(64);
const device = "b".repeat(64);
const origin = "https://rime.example";
const A = "c".repeat(64);
const B = "f".repeat(64);

function row(job: string, deadline: number, fence = 1): SharedApprovalRow {
  return {
    account,
    device,
    job,
    fence,
    deadline,
    expiresAt: deadline,
    client: "d".repeat(64),
    digest: "e".repeat(64),
    display: { appName: "app", method: "connect" },
    phase: "ready",
  };
}
const url = ({ job, deadline }: SharedApprovalRow) => confirmUrl(account, job, deadline);

const wait = (ms = RETURN_WAIT_MS) => vi.advanceTimersByTimeAsync(ms);

// oxlint-disable-next-line eslint/max-lines-per-function -- stub one browser and its verified account
async function setup(pathname = "/clients") {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const page = new EventTarget();
  const location = { origin, pathname, search: "" };
  class Channel extends EventTarget {
    close() {}
  }
  vi.stubGlobal("BroadcastChannel", Channel);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("location", location);
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
  vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
  let rows: SharedApprovalRow[] = [];
  let ended: string[] = [];
  let staying = false;
  vi.spyOn(SharedMailbox.prototype, "list").mockImplementation(() => Promise.resolve(rows));
  vi.spyOn(SharedMailbox.prototype, "read").mockImplementation(({ job }) =>
    Promise.resolve(rows.find((r) => r.job === job)),
  );
  const request = vi.fn<(_method: string, path: string) => Promise<JobOutcome>>((_method, path) => {
    const found = rows.find(({ job }) => path === `/v1/jobs/${job}/outcome`);
    if (found === undefined) throw new Error("unexpected job");
    return Promise.resolve(
      ended.includes(found.job)
        ? { state: "completed", job_id: found.job, session_applied: false }
        : {
            state: "awaiting_approval",
            job_id: found.job,
            approval: { fence: found.fence, deadline: found.deadline },
            session_applied: false,
          },
    );
  });
  const show = (target: string) => {
    const next = new URL(target, origin);
    location.pathname = next.pathname;
    location.search = next.search;
  };
  const verified = {
    accountId: account,
    key: { publicKey: device },
    rt: { db: tab(freshFactory()) },
    api: { now: () => 1000, withSignal: () => ({ protocol: 2, request }) },
  } as unknown as Account;
  const navigate = vi.fn<(target: string, by?: string) => void>();
  const watcher = watchSharedApprovals(
    verified,
    (target, by) => {
      navigate(target, by);
      show(target);
    },
    () => {},
    { stay: () => staying },
  );
  const visibility = (state: "hidden" | "visible") => {
    doc.visibilityState = state;
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  await wait(0);
  return {
    navigate,
    request,
    watcher,
    page,
    show,
    /** Another app is in front while `next` waits on this device, then Rime comes back. */
    comeBack: async (next: SharedApprovalRow[]) => {
      visibility("hidden");
      await wait(5000);
      rows = next;
      visibility("visible");
      await wait(0);
    },
    end: (...jobs: string[]) => {
      ended = jobs;
    },
    stay: (value: boolean) => {
      staying = value;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each(["/", "/clients", "/confirm", "/settings/notifications"])(
  "t541: the return to %s opens the announced request once the address did not come",
  async (pathname) => {
    const r = await setup(pathname);
    await r.comeBack([row(A, 2000)]);
    await wait(RETURN_WAIT_MS - 1);
    expect(r.navigate).not.toHaveBeenCalled();
    await wait(1);
    expect(r.navigate).toHaveBeenCalledExactlyOnceWith(url(row(A, 2000)), "return");
    r.watcher.stop();
  },
);

test("t541: a request that was opened and left stays closed on every return, until it asks anew", async () => {
  const r = await setup();
  await r.comeBack([row(A, 2000)]);
  await wait();
  r.show("/clients");
  await r.comeBack([row(A, 2000)]);
  await wait(20_000);
  expect(r.navigate).toHaveBeenCalledOnce();
  await r.comeBack([row(A, 2000, 2)]);
  await wait();
  expect(r.navigate).toHaveBeenCalledTimes(2);
  r.watcher.stop();
});

test("t541: the newest request opens, and an answered or expired one never does", async () => {
  const r = await setup();
  const [older, newer] = [row(A, 2000), row(B, 2100)];
  r.end(B);
  await r.comeBack([older, newer, row("9".repeat(64), 1000)]);
  await wait();
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(url(older), "return");
  r.show("/clients");
  r.end();
  await r.comeBack([older, newer]);
  await wait();
  expect(r.navigate).toHaveBeenLastCalledWith(url(newer), "return");
  r.end(A, B);
  r.show("/clients");
  await r.comeBack([row(A, 2000, 2), row(B, 2100, 2)]);
  await wait(20_000);
  expect(r.navigate).toHaveBeenCalledTimes(2);
  r.watcher.stop();
});

test("t541: an address that lands during the wait ends it, and the same request does not land twice", async () => {
  const r = await setup();
  const [tapped, newer] = [row(A, 2000), row(B, 2100)];
  await r.comeBack([tapped, newer]);
  await wait(400);
  r.show(url(tapped));
  void r.watcher.recordConfirmation(new URL(url(tapped), origin));
  await wait(20_000);
  expect(r.navigate).not.toHaveBeenCalled();
  r.watcher.stop();
});

test("t541: a page with something to keep stays, also after the work has ended", async () => {
  const r = await setup();
  r.stay(true);
  await r.comeBack([row(A, 2000)]);
  await wait();
  r.stay(false);
  await wait(20_000);
  expect(r.navigate).not.toHaveBeenCalled();
  r.watcher.stop();
});

test("t541: a server that cannot be reached at first does not lose the landing", async () => {
  const r = await setup();
  r.request.mockRejectedValue(new Error("offline"));
  await r.comeBack([row(A, 2000)]);
  await wait(1500);
  expect(r.navigate).not.toHaveBeenCalled();
  r.request.mockResolvedValue({
    state: "awaiting_approval",
    job_id: A,
    approval: { fence: 1, deadline: 2000 },
    session_applied: false,
  });
  await wait(2500);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(url(row(A, 2000)), "return");
  r.watcher.stop();
});

test("t541: a page that comes back from the page cache is a step in the history, not a return", async () => {
  const r = await setup();
  r.page.dispatchEvent(new Event("pagehide"));
  await r.comeBack([row(A, 2000)]);
  r.page.dispatchEvent(new Event("pageshow"));
  await wait(20_000);
  expect(r.navigate).not.toHaveBeenCalled();
  r.watcher.stop();
});
