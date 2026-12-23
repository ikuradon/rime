/* oxlint-disable typescript/no-unsafe-type-assertion -- only the account fields used by the component */
/* oxlint-disable eslint/max-lines -- the rendered form, one case per state */
/* oxlint-disable import/max-dependencies -- exercises the rendered form with a projected mailbox and verified history */
import type { JobOutcome } from "@rime/api-types";
import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { WorkerDiagnostics } from "../../worker/diagnostics.ts";
import { freshFactory, hex, tab } from "../../storage/test-support.ts";
import { approvalFixture, seedCurrentAccount } from "../../storage/test-job-support.ts";
import { displayHash } from "../../sync/shared-wire.ts";
import { emptySharedState, historyKey } from "../../sync/shared-state.ts";
import type { HistoryCandidate } from "../../sync/shared-types.ts";
import type { CatchUpResult } from "../../sync/types.ts";
import { ApiFailure } from "../../api/error.ts";
import { requestExpiredNotice } from "../../signer/shared-proposal.ts";
import type { Account } from "../account-flow.ts";
import type * as SharedNavigation from "../shared-navigation.ts";
import { SharedMailbox } from "../../worker/shared-mailbox.ts";
import { OUTCOME_UNAVAILABLE_NOTICE } from "../shared-choice.ts";

const accountId = hex(1);
const device = hex(2);
const job = hex(3);
const deadline = 2000;
const display = { appName: "app", method: "connect" };
const wait: JobOutcome = {
  job_id: job,
  state: "awaiting_approval",
  approval: { fence: 1, deadline },
  session_applied: false,
};
const mocks = vi.hoisted(() => ({
  outcome: vi.fn<() => Promise<JobOutcome>>(),
  wake: vi.fn<() => Promise<void>>(() => Promise.resolve()),
}));

vi.mock("$app/paths", () => ({ resolve: (url: string) => url }));
vi.mock("../shared-navigation.ts", async (original) => ({
  ...(await original<typeof SharedNavigation>()),
  approvalOutcome: mocks.outcome,
  wakeApproval: mocks.wake,
}));

const { default: SharedConfirmation } = await import("./SharedConfirmation.svelte");

beforeEach(() => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function setup(catchUp?: () => Promise<CatchUpResult>, now = () => 1000) {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, device, accountId);
  const mailbox = approvalFixture(db);
  await mailbox.project(
    accountId,
    device,
    wait,
    {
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
    },
    undefined,
    new AbortController().signal,
  );
  const account = {
    accountId,
    key: { publicKey: device },
    rt: { db },
    api: { now },
    log: { catchUp },
  } as unknown as Account;
  const open = () => render(SharedConfirmation, { account, job });
  return { mailbox, open, screen: open(), db };
}

// The first wait of the request, and the one that is open now, at these places of the log.
const waitAt = (approvalFence: number, originSeq: number) => ({
  record: {
    kind: "approval_pending",
    jobId: job,
    approvalFence,
    client: hex(4),
    validUntilMax: 5000,
  },
  originSeq,
  createdAt: 990,
});

test.each([
  ["a new connection came between the two waits", 5, true],
  ["the last connection is older than both waits", 2, false],
] as const)("t542: a request asked again says so if %s", async (_, connection, told) => {
  const snapshot = {
    pending: new Map(),
    connectionSeq: () => connection,
    shared: { pendingApprovals: new Map([waitAt(0, 3), waitAt(1, 7)].entries()) },
  };
  mocks.outcome.mockResolvedValue(wait);
  const { screen: view } = await setup(() =>
    Promise.resolve({ result: "current", snapshot } as unknown as CatchUpResult),
  );
  await waitFor(() => {
    expect(view.getByTestId("request-age").textContent).toContain("届いてから");
  });
  expect(view.queryByText(/つなぎ直しがあったので、もう一度/u) !== null).toBe(told);
});

test.each([
  [27235, 2, requestExpiredNotice, "manual", "denied"],
  [24242, 2, requestExpiredNotice, "manual", "denied"],
  [24242, 3, "承認か拒否かは、まだ確認できていません", "manual", "denied"],
  // The first answer may have been a refusal, so a repeated one is neither an approval nor automatic processing.
  [1, 2, "前と同じ要求だったので、前と同じ応答を送りました", "replay", "ok"],
] as const)(
  "kind %i terminal display uses the selected execution fence %i",
  async (eventKind, executionFence, text, mode, result) => {
    const responseEventId = hex(10);
    const record: HistoryCandidate = {
      kind: "job_history",
      jobId: job,
      executionFence,
      responseEventId,
      jobDeadline: 2000,
      client: hex(4),
      display: { appName: "app", method: "sign_event", eventKind, summary: requestExpiredNotice },
      mode,
      result,
    };
    const shared = emptySharedState();
    shared.historyCandidates.set(historyKey(record), {
      record,
      author: device,
      originSeq: 1,
      createdAt: 1600,
    });
    mocks.outcome.mockResolvedValue({
      job_id: job,
      state: "completed",
      response_event_id: responseEventId,
      response_fence: 2,
      session_applied: false,
    });
    await setup(() =>
      Promise.resolve({
        result: "current",
        snapshot: {
          head: { seq: 1, hash: hex(11) },
          anchor: new Uint8Array(),
          clients: new Map(),
          pending: new Map(),
          secrets: new Set(),
          currentRequest() {},
          shared,
        },
      }),
    );
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  },
);

test.each([
  ["completed", "承認か拒否かは、まだ確認できていません"],
  ["expired_with_response", "期限切れ"],
  ["closed", "終了しました"],
] as const)(
  "an old confirmation link for %s renders %s without a submit control",
  async (state, label) => {
    mocks.outcome.mockResolvedValue({ job_id: job, state, session_applied: false });
    const { mailbox, open, screen: initial } = await setup();
    expect(await screen.findByText(label)).toBeTruthy();
    initial.unmount();
    open();
    expect(await screen.findByText(label)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(mocks.wake).not.toHaveBeenCalled();
    expect((await mailbox.read({ account: accountId, device, job }))?.phase).toBe("ready");
  },
);

test("opening the link of a request no device took starts it once, however often the page reads the server", async () => {
  mocks.outcome.mockResolvedValue({ job_id: job, state: "open", session_applied: false });
  await setup();
  expect(await screen.findByText("要求の状態を確認しています。")).toBeTruthy();
  await waitFor(() => {
    expect(mocks.wake).toHaveBeenCalledOnce();
  });
  expect(mocks.wake).toHaveBeenCalledWith({ type: "approval.resume", account: accountId, job });
  const reads = mocks.outcome.mock.calls.length;
  await waitFor(() => {
    // A read that is still running takes no other one.
    window.dispatchEvent(new Event("pageshow"));
    expect(mocks.outcome.mock.calls.length).toBeGreaterThan(reads);
  });
  await screen.findByText("要求の状態を確認しています。");
  expect(mocks.wake).toHaveBeenCalledOnce();
});

test("a request another device is working on is not started from the link", async () => {
  mocks.outcome.mockResolvedValue({
    job_id: job,
    state: "open",
    lease_expires_at: 1060,
    session_applied: false,
  });
  await setup();
  expect(await screen.findByText("要求の状態を確認しています。")).toBeTruthy();
  expect(mocks.outcome).toHaveBeenCalled();
  expect(mocks.wake).not.toHaveBeenCalled();
});

test("a link to an unknown or foreign request starts nothing and says so", async () => {
  mocks.outcome.mockRejectedValue(new ApiFailure("not_found", 404));
  await setup();
  expect(await screen.findByText(/この要求は見つかりません/u)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  expect(mocks.wake).not.toHaveBeenCalled();
});

test("a reopened waiting form requires the same persisted fence and deadline", async () => {
  mocks.outcome.mockResolvedValue(wait);
  const { open, screen: initial } = await setup();
  expect(await screen.findByRole("button", { name: "拒否" })).toBeTruthy();
  initial.unmount();
  const reopened = open();
  expect(await screen.findByRole("button", { name: "拒否" })).toBeTruthy();
  reopened.unmount();
  mocks.outcome.mockResolvedValue({ ...wait, approval: { fence: 2, deadline } });
  open();
  await screen.findByRole("status");
  expect(screen.queryByRole("button", { name: "拒否" })).toBeNull();
});

test("a saved decision returns to the submitted state after reopening", async () => {
  mocks.outcome.mockResolvedValue(wait);
  const { open, mailbox, screen: initial } = await setup();
  await userEvent.setup().click(await screen.findByRole("button", { name: "拒否" }));
  const label = "判断を保存しました。共有の確認を待っています。";
  expect(await screen.findByText(label)).toBeTruthy();
  initial.unmount();
  open();
  expect(await screen.findByText(label)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "拒否" })).toBeNull();
  expect((await mailbox.read({ account: accountId, device, job }))?.phase).toBe("submitted");
  expect(mocks.wake).toHaveBeenCalledOnce();
});

test("submit refuses a choice when the server has replaced the fence since render", async () => {
  mocks.outcome.mockResolvedValueOnce(wait).mockResolvedValue({
    ...wait,
    approval: { fence: 2, deadline },
  });
  const { mailbox } = await setup();
  const button = await screen.findByRole("button", { name: "拒否" });
  await userEvent.setup().click(button);
  expect(mocks.outcome).toHaveBeenCalledTimes(2);
  expect((await mailbox.read({ account: accountId, device, job }))?.phase).toBe("ready");
  expect(mocks.wake).not.toHaveBeenCalled();
});

test("t464: a press whose server check fails says nothing was saved and leaves the form usable", async () => {
  mocks.outcome.mockResolvedValue(wait);
  const { mailbox } = await setup();
  const deny = await screen.findByRole("button", { name: "拒否" });
  mocks.outcome.mockRejectedValueOnce(new Error("offline"));
  await userEvent.setup().click(deny);
  expect((await screen.findByRole("alert")).textContent).toBe(OUTCOME_UNAVAILABLE_NOTICE);
  expect(screen.queryByText("判断を保存できませんでした。もう一度お試しください。")).toBeNull();
  expect((await mailbox.read({ account: accountId, device, job }))?.phase).toBe("ready");
  expect(mocks.wake).not.toHaveBeenCalled();
  const again = screen.getByRole<HTMLButtonElement>("button", { name: "拒否" });
  expect(again.disabled).toBe(false);
  await userEvent.setup().click(again);
  await waitFor(async () => {
    expect((await mailbox.read({ account: accountId, device, job }))?.phase).toBe("submitted");
  });
  expect(screen.queryByText(OUTCOME_UNAVAILABLE_NOTICE)).toBeNull();
});

test("t464: any other save failure keeps the generic text", async () => {
  mocks.outcome.mockResolvedValue(wait);
  const { mailbox } = await setup();
  const deny = await screen.findByRole("button", { name: "拒否" });
  vi.spyOn(SharedMailbox.prototype, "submit").mockRejectedValueOnce(new Error("boom"));
  await userEvent.setup().click(deny);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "判断を保存できませんでした。もう一度お試しください。",
  );
  expect((await mailbox.read({ account: accountId, device, job }))?.phase).toBe("ready");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "拒否" }).disabled).toBe(false);
});

test("the displayed countdown follows the corrected clock and disables expired decisions", async () => {
  mocks.outcome.mockResolvedValue(wait);
  let now = deadline - 1;
  const { open, screen: initial } = await setup(undefined, () => now);
  expect(await screen.findByText("あと 1 秒")).toBeTruthy();
  initial.unmount();
  const reopened = open();
  expect(await screen.findByText("あと 1 秒")).toBeTruthy();
  now = deadline;
  expect(
    await screen.findByText(
      "受付期限を過ぎました。要求の状態を確認しています。",
      {},
      { timeout: 2500 },
    ),
  ).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  reopened.unmount();
  open();
  expect(
    await screen.findByText("受付期限を過ぎました。要求の状態を確認しています。"),
  ).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

// oxlint-disable-next-line eslint/max-lines-per-function -- One pending ledger read spans both stages of the screen.
test("records a suppressed refresh and the ledger read that precedes completed display", async () => {
  const ledger = Promise.withResolvers<CatchUpResult>();
  const catchUp = vi.fn<() => Promise<CatchUpResult>>(() => ledger.promise);
  mocks.outcome.mockResolvedValue({
    job_id: job,
    state: "completed",
    response_event_id: hex(10),
    response_fence: 2,
    session_applied: false,
  });
  const { db } = await setup(catchUp);
  const diagnostics = new WorkerDiagnostics(db);
  try {
    await vi.waitFor(() => {
      expect(catchUp).toHaveBeenCalledTimes(1);
    });
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("pageshow"));
    await vi.waitFor(async () => {
      const rows = await diagnostics.read();
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ event: "confirmation-stage", job, result: "checking" }),
          expect.objectContaining({ event: "confirmation-ledger-started", job }),
          expect.objectContaining({ event: "confirmation-refresh-suppressed", job, count: 2 }),
        ]),
      );
      // B1 (t430 P2-1): a terminal outcome is shown without reading the mailbox first.
      expect(rows.some((row) => row.event.startsWith("confirmation-mailbox"))).toBe(false);
    });
    expect(mocks.outcome).toHaveBeenCalledTimes(1);
    ledger.resolve({
      result: "current",
      snapshot: {
        head: { seq: 1, hash: hex(11) },
        anchor: new Uint8Array(),
        clients: new Map(),
        pending: new Map(),
        secrets: new Set(),
        currentRequest() {},
        shared: emptySharedState(),
      },
    });
    expect(await screen.findByText("承認か拒否かは、まだ確認できていません")).toBeTruthy();
    await vi.waitFor(async () => {
      const rows = await diagnostics.read();
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: "confirmation-ledger",
            job,
            result: "ok",
          }),
          expect.objectContaining({ event: "confirmation-stage", job, result: "completed" }),
        ]),
      );
      expect(
        rows.find((row) => row.event === "confirmation-ledger")?.durationMs,
      ).toBeGreaterThanOrEqual(0);
    });
  } finally {
    db.close();
  }
});
