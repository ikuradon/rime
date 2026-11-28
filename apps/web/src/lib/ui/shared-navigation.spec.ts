/* oxlint-disable typescript/no-unsafe-type-assertion -- minimal verified-account and SW fixtures */
import type { JobOutcome } from "@rime/api-types";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  SHARED_APPROVAL_CHANNEL,
  SharedMailbox,
  type SharedApprovalRow,
} from "../worker/shared-mailbox.ts";
import { confirmUrl } from "./confirm-contract.ts";
import type { Account } from "./account-flow.ts";
import { watchSharedApprovals } from "./shared-navigation.ts";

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
  vi.spyOn(SharedMailbox.prototype, "read").mockImplementation(({ job: id }) =>
    Promise.resolve(rows.find((r) => r.job === id)),
  );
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
  const banner = vi.fn<(count: number, url: string | undefined) => void>();
  const start = () =>
    watchSharedApprovals(
      {
        accountId: account,
        key: { publicKey: device },
        rt: { db: {} },
        api: { now: () => 1000, withSignal: () => ({ protocol: 2, request }) },
      } as unknown as Account,
      navigate,
      banner,
    );
  const check = async () => {
    page.dispatchEvent(new Event("pageshow"));
    await vi.advanceTimersByTimeAsync(0);
  };
  return {
    doc,
    location,
    start,
    check,
    navigate,
    banner,
    request,
    list,
    serviceWorker,
    channels,
    controller,
    postMessage,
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

test("visible checks offer the earliest ready deadline without replacing an open confirmation", async () => {
  const r = setup();
  const early = row("f".repeat(64), 1100);
  r.setRows([row(), early, { ...row("1".repeat(64), 1050), phase: "submitted" }]);
  r.doc.visibilityState = "hidden";
  const { stop } = r.start();
  await r.check();
  expect(r.list).not.toHaveBeenCalled();
  r.doc.visibilityState = "visible";
  r.doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  const url = confirmUrl(account, early.job, early.deadline);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(url);
  expect(r.banner).toHaveBeenLastCalledWith(2, url);
  expect(r.request).toHaveBeenCalledExactlyOnceWith("GET", `/v1/jobs/${early.job}/outcome`);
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
  expect(r.banner).toHaveBeenLastCalledWith(1, confirmUrl(account, job, 2000));
  r.setRows([row(job, 1900, 2)]);
  await r.check();
  expect(r.navigate).toHaveBeenCalledTimes(2);
  r.location.pathname = "/";
  await r.check();
  expect(r.navigate).toHaveBeenCalledTimes(2);
  stop();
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
  expect(r.banner).toHaveBeenLastCalledWith(1, confirmUrl(account, job, 2000));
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

test("approval.changed only wakes the check for a trusted message from the expected worker", async () => {
  const r = setup();
  r.setRows([]);
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  r.list.mockClear();
  const send = (source: object, accountId: string, isTrusted: boolean) => {
    const event = Object.assign(new Event("message"), {
      source,
      data: { type: "approval.changed", account: accountId, job },
    });
    Object.defineProperty(event, "isTrusted", { value: isTrusted });
    r.serviceWorker.dispatchEvent(event);
  };
  send(r.controller, account, false);
  send(r.controller, "f".repeat(64), true);
  send({}, account, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(r.list).not.toHaveBeenCalled();
  r.setRows([row()]);
  send(r.controller, account, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(r.navigate).toHaveBeenCalledOnce();
  stop();
});

test("a same-origin broadcast wakes an idle foreground page even when direct delivery is absent", async () => {
  const r = setup();
  r.setRows([]);
  const { stop } = r.start();
  await vi.advanceTimersByTimeAsync(0);
  r.setRows([row()]);
  const send = (eventOrigin: string) => {
    const event = new MessageEvent("message", {
      origin: eventOrigin,
      data: { type: "approval.changed", account, job },
    });
    Object.defineProperty(event, "isTrusted", { value: true });
    r.channels.get(SHARED_APPROVAL_CHANNEL)?.dispatchEvent(event);
  };
  send("https://elsewhere.example");
  await vi.advanceTimersByTimeAsync(0);
  expect(r.navigate).not.toHaveBeenCalled();
  send(origin);
  await vi.advanceTimersByTimeAsync(0);
  expect(r.navigate).toHaveBeenCalledExactlyOnceWith(confirmUrl(account, job, 2000));
  stop();
});
