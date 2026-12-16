/* oxlint-disable typescript/no-unsafe-type-assertion -- only the account and flow fields used by the component */
/* oxlint-disable eslint/max-lines-per-function, import/max-dependencies -- each case walks one stalled read on the real component */
// B1 (t438): the connect sheet's own mailbox reads settle on the interactive timeout. A read that never settles
// must not leave the sheet waiting for ever, must not count as verification, and must show only what was verified.
import type { JobOutcome } from "@rime/api-types";
import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { INTERACTIVE_STORAGE_MS } from "../../storage/index.ts";
import { freshFactory, hex, stallTransactions, tab } from "../../storage/test-support.ts";
import { approvalFixture, seedCurrentAccount } from "../../storage/test-job-support.ts";
import { connectSecretTag } from "../../signer/connect-tag.ts";
import type { ApprovalPending } from "../../sync/shared-types.ts";
import { displayHash } from "../../sync/shared-wire.ts";
import { SharedMailbox } from "../../worker/shared-mailbox.ts";
import type { Account } from "../account-flow.ts";
import type { ConnectResult } from "../connect-approval.ts";
import type { ConnectFlow } from "../connect-flow.svelte.ts";
import type * as SharedNavigation from "../shared-navigation.ts";
import { approvals } from "../sheet/auto-navigation.svelte.ts";
import { COMPLETED_RESULT_MS, READ_STALLED_NOTICE, SAVE_STALLED_NOTICE } from "../storage-stall.ts";

const accountId = hex(1);
const device = hex(2);
const job = hex(3);
const deadline = 2000;
const secret = "sheet-secret";
const tag = connectSecretTag(secret);
const display = { appName: "app", method: "connect" };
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
  display,
  displayHash: displayHash(display),
  client: hex(4),
  requestId: "request",
  requestHash: hex(5),
  expiryResponseEventId: hex(6),
  validUntilMax: 3000,
};
const mocks = vi.hoisted(() => ({
  outcome: vi.fn<(account: unknown, job: string) => Promise<JobOutcome>>(),
  wake: vi.fn<() => Promise<void>>(() => Promise.resolve()),
}));

vi.mock("$app/paths", () => ({ resolve: (url: string) => url }));
vi.mock("../shared-navigation.ts", async (original) => ({
  ...(await original<typeof SharedNavigation>()),
  approvalOutcome: mocks.outcome,
  wakeApproval: mocks.wake,
}));

const { default: ConnectApproval } = await import("./ConnectApproval.svelte");

const FORM = "この URI からの接続の要求";
const WAITING =
  "アプリに貼り付けたら、このシートを開いたままお待ちください。この URI からの接続の要求がこの端末に届くと、ここで承認できます。";
const LOST = "先に判断が保存されていたため、この操作は保存されませんでした。";
/** The timeout plus the time the page needs to show it; well inside the 5 s retry. */
const WITHIN = { timeout: INTERACTIVE_STORAGE_MS + 1500 };
const readonly = (mode: IDBTransactionMode): boolean => mode === "readonly";
const mainReadwrite = (mode: IDBTransactionMode, name: string): boolean =>
  mode === "readwrite" && name === "rime";

let restore: (() => void) | undefined;
beforeEach(() => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  mocks.outcome.mockResolvedValue(wait);
});
afterEach(() => {
  restore?.();
  restore = undefined;
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  approvals.inline = undefined;
});

async function setup(now: () => number = () => 1000) {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, device, accountId);
  const mailbox = approvalFixture(db);
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  const result = vi.fn<() => Promise<ConnectResult>>(() => Promise.resolve({ kind: "unknown" }));
  const flow = { inlineResult: result } as unknown as ConnectFlow;
  const account = {
    accountId,
    key: { publicKey: device },
    rt: { db },
    api: { now },
  } as unknown as Account;
  return { result, open: () => render(ConnectApproval, { flow, account, secret, tag }) };
}

function stallReads(kind: "never" | "late") {
  const stall = stallTransactions(kind, readonly);
  restore = () => {
    stall.restore();
  };
  return stall;
}

/** A visible wake: the component reads the mailbox again at once (as on a worker hint). */
function wake(): void {
  document.dispatchEvent(new Event("visibilitychange"));
}

function pause(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 100);
  });
}

const form = () => screen.queryByRole("region", { name: FORM });

test("a mailbox list that never settles while binding shows the stall notice and the fallback", async () => {
  const { open } = await setup();
  const stall = stallReads("never");
  const started = performance.now();
  open();
  const alert = await screen.findByRole("alert", {}, WITHIN);
  expect(performance.now() - started).toBeLessThan(INTERACTIVE_STORAGE_MS + 1500);
  expect(alert.textContent).toBe(READ_STALLED_NOTICE);
  // Nothing was verified: no form, no strip exclusion, no outcome fetched for an unread row; the fallback text stays.
  expect(form()).toBeNull();
  expect(screen.getByText(WAITING)).toBeTruthy();
  expect(approvals.inline).toBeUndefined();
  expect(mocks.outcome).not.toHaveBeenCalled();
  expect(stall.stalled).toBeGreaterThan(0);
  expect(stall.aborts).toBeGreaterThan(0);
  // Control is back: when the engine answers again the next read binds the row and the notice goes.
  stall.restore();
  restore = undefined;
  wake();
  expect(await screen.findByRole("button", { name: "拒否" })).toBeTruthy();
  expect(screen.queryByText(READ_STALLED_NOTICE)).toBeNull();
  expect(approvals.inline).toEqual({ job, fence: 1 });
});

test("a list that settles only after its timeout does not bind a stale row", async () => {
  const { open } = await setup();
  const stall = stallReads("late");
  open();
  expect((await screen.findByRole("alert", {}, WITHIN)).textContent).toBe(READ_STALLED_NOTICE);
  // The engine answers late with the row; the sheet already gave up on that read.
  stall.release();
  await pause();
  expect(form()).toBeNull();
  expect(approvals.inline).toBeUndefined();
  expect(mocks.outcome).not.toHaveBeenCalled();
  expect(screen.getByText(READ_STALLED_NOTICE)).toBeTruthy();
});

test("a refresh whose list never settles keeps the verified form, says so, and reads again later", async () => {
  const { open } = await setup();
  open();
  const deny = await screen.findByRole<HTMLButtonElement>("button", { name: "拒否" });
  const stall = stallReads("never");
  wake();
  expect((await screen.findByRole("alert", {}, WITHIN)).textContent).toBe(READ_STALLED_NOTICE);
  // The last verified display stays and its buttons are usable; the stall verified nothing new.
  expect(form()).not.toBeNull();
  expect(deny.disabled).toBe(false);
  expect(approvals.inline).toEqual({ job, fence: 1 });
  expect(stall.aborts).toBeGreaterThan(0);
  // The refresh is no longer stuck "running": the next wake reads, and the notice goes with a good read.
  stall.restore();
  restore = undefined;
  wake();
  await waitFor(() => {
    expect(screen.queryByRole("alert")).toBeNull();
  });
  expect(form()).not.toBeNull();
});

test("a refresh list that settles only after its timeout does not move the sheet", async () => {
  const { open } = await setup();
  open();
  await screen.findByRole("button", { name: "拒否" });
  const stall = stallReads("late");
  wake();
  expect((await screen.findByRole("alert", {}, WITHIN)).textContent).toBe(READ_STALLED_NOTICE);
  stall.release();
  await pause();
  expect(form()).not.toBeNull();
  expect(approvals.inline).toEqual({ job, fence: 1 });
  expect(screen.getByText(READ_STALLED_NOTICE)).toBeTruthy();
});

test("a re-read after a refused save that never settles frees the buttons without claiming the save was lost", async () => {
  const { open } = await setup();
  open();
  const deny = await screen.findByRole<HTMLButtonElement>("button", { name: "拒否" });
  // The mailbox refuses the save (as when another surface decided first); then its row cannot be read back.
  vi.spyOn(SharedMailbox.prototype, "submit").mockResolvedValue(false);
  stallReads("never");
  await userEvent.setup().click(deny);
  const alert = await screen.findByRole("alert", {}, WITHIN);
  expect(alert.textContent).toBe(READ_STALLED_NOTICE);
  expect(alert.textContent).not.toBe(SAVE_STALLED_NOTICE);
  expect(screen.queryByText(LOST)).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "拒否" }).disabled).toBe(false);
  expect(mocks.wake).not.toHaveBeenCalled();
});

const DEADLINE_PASSED = "受付期限を過ぎました。要求の状態を確認しています。";

// Rework 1 (t440 P2): the save notice is drawn only in the actionable form. Past the deadline the form shows the
// deadline text instead, so a stalled refresh there must still say that the read did not answer.
test("a refresh that stalls past the deadline still shows the read notice after a stalled save", async () => {
  let now = 1000;
  const { open } = await setup(() => now);
  open();
  const deny = await screen.findByRole<HTMLButtonElement>("button", { name: "拒否" });
  const writes = stallTransactions("never");
  restore = () => {
    writes.restore();
  };
  await userEvent.setup().click(deny);
  expect((await screen.findByRole("alert", {}, WITHIN)).textContent).toBe(SAVE_STALLED_NOTICE);
  writes.restore();
  const reads = stallReads("never");
  // The deadline passes while the server still says the approval is open; the form was verified before.
  now = deadline;
  wake();
  expect(await screen.findByText(DEADLINE_PASSED)).toBeTruthy();
  expect((await screen.findByRole("alert", {}, WITHIN)).textContent).toBe(READ_STALLED_NOTICE);
  expect(screen.queryByText(SAVE_STALLED_NOTICE)).toBeNull();
  expect(reads.aborts).toBeGreaterThan(0);
});

// Rework 1 (t440 follow-up): the permission-log read behind a completed result is bounded too.
test(
  "a completed outcome whose permission-log read never settles shows 処理済み within the bound and ends the request",
  { timeout: 15_000 },
  async () => {
    const { open, result } = await setup();
    open();
    await screen.findByRole("button", { name: "拒否" });
    result.mockReturnValue(new Promise(() => {}));
    mocks.outcome.mockResolvedValue({
      ...wait,
      state: "completed",
      response_event_id: hex(7),
    });
    const started = performance.now();
    wake();
    expect(
      await screen.findByText("処理済み", {}, { timeout: COMPLETED_RESULT_MS + 3000 }),
    ).toBeTruthy();
    expect(performance.now() - started).toBeGreaterThanOrEqual(COMPLETED_RESULT_MS - 500);
    // Only the server-confirmed completion is stated; nothing claims a connection.
    expect(screen.getByText("結果は「接続アプリ」で確かめてください。")).toBeTruthy();
    expect(screen.queryByText("つながりました。クライアントの画面で確かめてください。")).toBeNull();
    expect(form()).toBeNull();
    expect(approvals.inline).toBeUndefined();
  },
);

// B1 (t443 rework, C): the inline approval offers no decision before a readwrite of the main database is known to run.
test("the inline decisions stay disabled while the probe has not answered, and come back when the holder releases", async () => {
  const { open } = await setup();
  const stall = stallTransactions("late", mainReadwrite);
  restore = () => {
    stall.restore();
  };
  open();
  const deny = await screen.findByRole<HTMLButtonElement>("button", { name: "拒否" });
  expect(deny.disabled).toBe(true);
  await userEvent.setup().click(deny);
  // Only the probe's readwrite: the press started no save.
  expect(stall.stalled).toBe(1);
  expect((await screen.findByRole("alert", {}, WITHIN)).textContent).toBe(READ_STALLED_NOTICE);
  stall.release();
  await waitFor(
    () => {
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "拒否" }).disabled).toBe(false);
    },
    { timeout: 3000 },
  );
  expect(screen.queryByRole("alert")).toBeNull();
});
