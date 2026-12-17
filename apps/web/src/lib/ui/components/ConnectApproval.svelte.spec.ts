/* oxlint-disable typescript/no-unsafe-type-assertion -- only the account and flow fields used by the component */
/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, import/max-dependencies -- one rendered form, its mailbox and its races */
// t418: the connect sheet's inline approval (docs/ui-sheets.md 4.5). The rows come from the real mailbox
// projection; only the server outcome, the worker wake and the log result are replaced.
import type { JobOutcome } from "@rime/api-types";
import { cleanup, render, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { freshFactory, hex, stallTransactions, tab } from "../../storage/test-support.ts";
import { SAVE_STALLED_NOTICE } from "../storage-stall.ts";
import { OUTCOME_UNAVAILABLE_NOTICE, PRESS_OUTCOME_MS } from "../shared-choice.ts";
import { startApprovalPageDiagnostics } from "../approval-diagnostics.ts";
import { WorkerDiagnostics } from "../../worker/diagnostics.ts";
import { approvalFixture, seedCurrentAccount } from "../../storage/test-job-support.ts";
import type { Connection } from "../../storage/connection.ts";
import { connectSecretTag } from "../../signer/connect-tag.ts";
import type { ApprovalPending } from "../../sync/shared-types.ts";
import { displayHash } from "../../sync/shared-wire.ts";
import type { Account } from "../account-flow.ts";
import type { ConnectResult } from "../connect-approval.ts";
import type { ConnectFlow } from "../connect-flow.svelte.ts";
import type * as SharedNavigation from "../shared-navigation.ts";
import { approvals } from "../sheet/auto-navigation.svelte.ts";
import { SharedMailbox, type SharedApprovalRow } from "../../worker/shared-mailbox.ts";

const accountId = hex(1);
const device = hex(2);
const job = hex(3);
const otherDevice = hex(8);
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
  outcome: vi.fn<(account: unknown, job: string, diagnostics?: unknown) => Promise<JobOutcome>>(),
  wake: vi.fn<() => Promise<void>>(() => Promise.resolve()),
}));

vi.mock("$app/paths", () => ({ resolve: (url: string) => url }));
vi.mock("../shared-navigation.ts", async (original) => ({
  ...(await original<typeof SharedNavigation>()),
  approvalOutcome: mocks.outcome,
  wakeApproval: mocks.wake,
}));

const { default: ConnectApproval } = await import("./ConnectApproval.svelte");
const { default: SharedConfirmation } = await import("./SharedConfirmation.svelte");

const FORM = "この URI からの接続の要求";
const WAITING =
  "アプリに貼り付けたら、このシートを開いたままお待ちください。この URI からの接続の要求がこの端末に届くと、ここで承認できます。";
const CONNECTED = "つながりました。クライアントの画面で確かめてください。";

beforeEach(() => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  mocks.outcome.mockResolvedValue(wait);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  approvals.inline = undefined;
});

function accountFor(db: Connection, now = () => 1000): Account {
  return { accountId, key: { publicKey: device }, rt: { db }, api: { now } } as unknown as Account;
}

async function setup(now?: () => number) {
  const factory = freshFactory();
  const db = tab(factory);
  await seedCurrentAccount(db, device, accountId);
  const mailbox = approvalFixture(db);
  const result = vi.fn<() => Promise<ConnectResult>>(() => Promise.resolve({ kind: "unknown" }));
  const flow = { inlineResult: result } as unknown as ConnectFlow;
  const account = accountFor(db, now);
  const open = (props: { account?: Account; tag?: string } = {}) =>
    render(ConnectApproval, { flow, account, secret, tag, ...props });
  return { factory, db, mailbox, result, flow, account, open };
}

/** Long enough for the started reads to settle (nothing here waits on a timer). */
function pause(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
}

/** A visible wake: the component reads the mailbox again at once (as on a worker hint). */
function wake(): void {
  document.dispatchEvent(new Event("visibilitychange"));
}

const ids = { account: accountId, device, job };
const form = () => screen.queryByRole("region", { name: FORM });

/** B1 (t443): decision buttons are enabled once the sheet's probe of the main database has committed. */
async function ready<T extends HTMLElement>(button: T): Promise<T> {
  await waitFor(() => {
    expect(button.hasAttribute("disabled")).toBe(false);
  });
  return button;
}

test("a row this device deferred with this sheet's secret is shown inline once the outcome matches", async () => {
  const { mailbox, open } = await setup();
  open();
  expect(await screen.findByText(WAITING)).toBeTruthy();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  wake();
  const region = await screen.findByRole("region", { name: FORM });
  expect(within(region).getByRole("button", { name: /^つなぐ（最小）/u })).toBeTruthy();
  expect(within(region).getByRole("button", { name: "拒否" })).toBeTruthy();
  expect(screen.queryByText(WAITING)).toBeNull();
  expect(approvals.inline).toEqual({ job, fence: 1 });
});

type Fixture = ReturnType<typeof approvalFixture>;
test.each([
  [
    "no tag (another device deferred, or an older worker)",
    (mailbox: Fixture) =>
      mailbox.project(accountId, device, wait, pending, undefined, new AbortController().signal),
  ],
  [
    "another secret's tag",
    (mailbox: Fixture) =>
      mailbox.projectTagged(accountId, device, wait, pending, connectSecretTag("another-secret")),
  ],
])("a row with %s is never shown inline", async (_case, project) => {
  const { mailbox, open } = await setup();
  await project(mailbox);
  open();
  expect(await screen.findByText(WAITING)).toBeTruthy();
  wake();
  // Give the reads time to finish: the row is listed, but never bound.
  await waitFor(() => {
    expect(mocks.outcome).not.toHaveBeenCalled();
  });
  await pause();
  expect(form()).toBeNull();
  expect(screen.queryByRole("button", { name: "拒否" })).toBeNull();
  expect(approvals.inline).toBeUndefined();
});

test("a bound row whose outcome is for another fence is not shown", async () => {
  mocks.outcome.mockResolvedValue({ ...wait, approval: { fence: 2, deadline } });
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  await waitFor(() => {
    expect(mocks.outcome).toHaveBeenCalled();
  });
  await pause();
  expect(form()).toBeNull();
  expect(approvals.inline).toBeUndefined();
});

test("つなぐ saves the choice through the mailbox and wakes the worker once", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  const button = await screen.findByRole("button", { name: /^つなぐ（最小）/u });
  await userEvent.setup().click(button);
  expect(await screen.findByText("判断を保存しました。共有の確認を待っています。")).toBeTruthy();
  expect(screen.getByText("このシートを閉じても、保存した判断は取り消されません。")).toBeTruthy();
  expect(await mailbox.read(ids)).toMatchObject({
    phase: "submitted",
    selection: { action: "once", template: "minimal" },
    connectTag: tag,
  });
  expect(mocks.wake).toHaveBeenCalledExactlyOnceWith({
    type: "approval.resume",
    account: accountId,
    job,
  });
  // The page never claims a connection by itself.
  expect(screen.queryByText(CONNECTED)).toBeNull();
});

test("L113: a double press saves one choice; the later press changes nothing", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  const connect = await ready(await screen.findByRole("button", { name: /^つなぐ（最小）/u }));
  const deny = screen.getByRole("button", { name: "拒否" });
  connect.click();
  connect.click();
  deny.click();
  expect(await screen.findByText("判断を保存しました。共有の確認を待っています。")).toBeTruthy();
  expect((await mailbox.read(ids))?.selection).toEqual({ action: "once", template: "minimal" });
  expect(mocks.wake).toHaveBeenCalledOnce();
  // Its own second press is not another surface's save.
  await pause();
  expect(
    screen.queryByText("先に判断が保存されていたため、この操作は保存されませんでした。"),
  ).toBeNull();
  expect(mocks.outcome).toHaveBeenCalledTimes(2);
});

test("L113: inline and /confirm on one device: the first save wins and the inline loser says only that", async () => {
  const { mailbox, open, account } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  const inline = await screen.findByRole("region", { name: FORM });
  const confirm = render(SharedConfirmation, { account, job });
  const confirmDeny = await within(confirm.container).findByRole("button", { name: "拒否" });
  await userEvent.setup().click(confirmDeny);
  await waitFor(async () => {
    expect(await mailbox.read(ids)).toMatchObject({
      phase: "submitted",
      selection: { action: "deny" },
    });
  });
  // The inline form was rendered before the other save; pressing it now must not save a second choice.
  await userEvent.setup().click(within(inline).getByRole("button", { name: /^つなぐ（最小）/u }));
  expect(
    await screen.findByText("先に判断が保存されていたため、この操作は保存されませんでした。"),
  ).toBeTruthy();
  expect(
    screen.getByText("この端末で判断が保存されています。共有の確認を待っています。"),
  ).toBeTruthy();
  expect((await mailbox.read(ids))?.selection).toEqual({ action: "deny" });
  expect(mocks.wake).toHaveBeenCalledOnce();
});

test("L113: two tabs press at the same time: exactly one choice is saved", async () => {
  const first = await setup();
  await first.mailbox.projectTagged(accountId, device, wait, pending, tag);
  first.open();
  const second = render(ConnectApproval, {
    flow: first.flow,
    account: accountFor(tab(first.factory)),
    secret,
    tag,
  });
  await waitFor(() => {
    expect(screen.getAllByRole("button", { name: /^つなぐ（最小）/u })).toHaveLength(2);
  });
  await Promise.all(screen.getAllByRole("button").map((button) => ready(button)));
  const a = screen.getAllByRole("button", { name: /^つなぐ（最小）/u });
  const b = within(second.container).getByRole("button", { name: "拒否" });
  a[0]?.click();
  b.click();
  await waitFor(() => {
    expect(
      screen.queryAllByText("先に判断が保存されていたため、この操作は保存されませんでした。"),
    ).toHaveLength(1);
  });
  expect(screen.getAllByText("判断を保存しました。共有の確認を待っています。")).toHaveLength(1);
  const saved = await first.mailbox.read(ids);
  expect(saved?.phase).toBe("submitted");
  expect(mocks.wake).toHaveBeenCalledOnce();
});

test("a choice accepted on another device is reported as such, never as connected", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  await screen.findByRole("region", { name: FORM });
  await mailbox.project(
    accountId,
    device,
    wait,
    pending,
    otherDevice,
    new AbortController().signal,
  );
  wake();
  const region = await screen.findByRole("region", { name: FORM });
  expect(
    await within(region).findByText("別の端末で受け付けました。", { selector: "p" }),
  ).toBeTruthy();
  expect(screen.queryByText(CONNECTED)).toBeNull();
  expect(screen.queryByRole("button", { name: "拒否" })).toBeNull();
});

test.each([
  [{ kind: "connected" }, [CONNECTED]],
  [
    { kind: "denied", unspent: true },
    [
      "この接続の要求は拒否されました。",
      "結果を確かめた時点では、この URI はまだ使える状態でした。",
    ],
  ],
  [{ kind: "denied", unspent: false }, ["この接続の要求は拒否されました。"]],
  [{ kind: "unknown" }, ["処理済み", "結果は「接続アプリ」で確かめてください。"]],
] as const)("a completed job shows only the verified result %o", async (verdict, texts) => {
  const { mailbox, open, result } = await setup();
  result.mockResolvedValue(verdict);
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  await screen.findByRole("region", { name: FORM });
  // The worker finished: the server says completed and the projection removed the row.
  const done: JobOutcome = { job_id: job, state: "completed", session_applied: true };
  mocks.outcome.mockResolvedValue(done);
  await mailbox.project(
    accountId,
    device,
    done,
    undefined,
    undefined,
    new AbortController().signal,
  );
  wake();
  await waitFor(() => {
    expect(texts.map((text) => screen.queryByText(text) !== null)).toEqual(texts.map(() => true));
  });
  expect(result).toHaveBeenCalledWith(expect.anything(), done, { job, fence: 1 }, secret);
  expect(form()).toBeNull();
  expect(approvals.inline).toBeUndefined();
  // A spent secret waits for nothing more; otherwise the URI may still be used.
  const connected = verdict.kind === "connected";
  expect(screen.queryByText(WAITING) === null).toBe(connected);
  expect(screen.queryByText(CONNECTED) !== null).toBe(connected);
});

test.each([
  ["expired_with_response", ["承認期限切れ", "依頼元のアプリから送り直してください。"]],
  ["closed", ["終了しました"]],
] as const)("a %s job ends the inline form", async (state, texts) => {
  const { mailbox, open, result } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  await screen.findByRole("region", { name: FORM });
  mocks.outcome.mockResolvedValue({ job_id: job, state, session_applied: false });
  wake();
  await waitFor(() => {
    expect(texts.map((text) => screen.queryByText(text) !== null)).toEqual(texts.map(() => true));
  });
  expect(form()).toBeNull();
  expect(result).not.toHaveBeenCalled();
});

test("past the deadline the form says so and offers no choice", async () => {
  let now = deadline - 1;
  const { mailbox, open } = await setup(() => now);
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  await screen.findByRole("button", { name: "拒否" });
  now = deadline;
  wake();
  expect(
    await screen.findByText("受付期限を過ぎました。要求の状態を確認しています。"),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "拒否" })).toBeNull();
});

test("a reconfirm deferred elsewhere (untagged new fence) leaves the sheet and returns to the strip", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  await screen.findByRole("region", { name: FORM });
  expect(approvals.inline).toEqual({ job, fence: 1 });
  const next = { ...pending, approvalFence: 2 };
  const moved = { ...wait, approval: { fence: 2, deadline } };
  mocks.outcome.mockResolvedValue(moved);
  await mailbox.project(accountId, device, moved, next, undefined, new AbortController().signal);
  wake();
  await waitFor(() => {
    expect(form()).toBeNull();
  });
  expect(approvals.inline).toBeUndefined();
  expect(screen.getByText(WAITING)).toBeTruthy();
});

test("closing the sheet (unmount) undecided puts the request back on the strip", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  const view = open();
  await screen.findByRole("region", { name: FORM });
  expect(approvals.inline).toEqual({ job, fence: 1 });
  view.unmount();
  expect(approvals.inline).toBeUndefined();
  expect((await mailbox.read(ids))?.phase).toBe("ready");
  expect(mocks.wake).not.toHaveBeenCalled();
});

const SAVE_FAILED = "判断を保存できませんでした。もう一度お試しください。";

test("a failed save says so and leaves the form", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  const deny = await screen.findByRole("button", { name: "拒否" });
  // A save that fails for a reason other than a stall keeps the generic text.
  vi.spyOn(SharedMailbox.prototype, "submit").mockRejectedValueOnce(new Error("boom"));
  await userEvent.setup().click(deny);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", SAVE_FAILED);
  expect((await mailbox.read(ids))?.phase).toBe("ready");
  expect(mocks.wake).not.toHaveBeenCalled();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "拒否" }).disabled).toBe(false);
});

test("t464: a press whose server check fails says nothing was saved, writes no row, and leaves the form usable", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  const deny = await screen.findByRole("button", { name: "拒否" });
  const submit = vi.spyOn(SharedMailbox.prototype, "submit");
  mocks.outcome.mockRejectedValueOnce(new Error("offline"));
  await userEvent.setup().click(deny);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(OUTCOME_UNAVAILABLE_NOTICE);
  expect(screen.queryByText(SAVE_FAILED)).toBeNull();
  // Nothing was written: no mailbox transaction began, the row is still ready, the worker was not woken.
  expect(submit).not.toHaveBeenCalled();
  expect((await mailbox.read(ids))?.phase).toBe("ready");
  expect(mocks.wake).not.toHaveBeenCalled();
  const again = await ready(screen.getByRole<HTMLButtonElement>("button", { name: "拒否" }));
  // The form is usable: a retry with a healthy server saves.
  await userEvent.setup().click(again);
  expect(await screen.findByText("判断を保存しました。共有の確認を待っています。")).toBeTruthy();
  expect(screen.queryByText(OUTCOME_UNAVAILABLE_NOTICE)).toBeNull();
  expect((await mailbox.read(ids))?.phase).toBe("submitted");
});

test("t464: a press hands the page diagnostics and the press limit to the server check", async () => {
  const { db, mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  const diagnostics = new WorkerDiagnostics(db);
  const stop = startApprovalPageDiagnostics(diagnostics);
  try {
    open();
    const deny = await screen.findByRole("button", { name: "拒否" });
    mocks.outcome.mockClear();
    await userEvent.setup().click(deny);
    await screen.findByText("判断を保存しました。共有の確認を待っています。");
    expect(mocks.outcome).toHaveBeenCalledWith(
      expect.anything(),
      job,
      diagnostics,
      PRESS_OUTCOME_MS,
    );
  } finally {
    stop();
  }
});

test("B1: a save that does not settle says saving could not be confirmed and frees the buttons", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  const deny = await screen.findByRole("button", { name: "拒否" });
  const stall = stallTransactions("never");
  try {
    await userEvent.setup().click(deny);
    expect((await screen.findByRole("alert", {}, { timeout: 4000 })).textContent).toBe(
      SAVE_STALLED_NOTICE,
    );
    expect(screen.queryByText("判断を保存できませんでした。もう一度お試しください。")).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "拒否" }).disabled).toBe(false);
    expect(mocks.wake).not.toHaveBeenCalled();
  } finally {
    stall.restore();
  }
});

/** A's outcome for A's job, B's for any other. */
function outcomeFor(id: string, forA: JobOutcome, forB: JobOutcome): JobOutcome {
  return id === job ? forA : forB;
}

test("B1 (t431): the save notice of request A does not appear on the next request B", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  const deny = await screen.findByRole("button", { name: "拒否" });
  const stall = stallTransactions("never");
  try {
    await userEvent.setup().click(deny);
    expect((await screen.findByRole("alert", {}, { timeout: 4000 })).textContent).toBe(
      SAVE_STALLED_NOTICE,
    );
  } finally {
    stall.restore();
  }
  // The server moves A to another fence, and a new request B arrives for this sheet.
  const jobB = hex(9);
  const waitB: JobOutcome = { ...wait, job_id: jobB };
  mocks.outcome.mockImplementation((_account, id) =>
    Promise.resolve(outcomeFor(id, { ...wait, approval: { fence: 2, deadline } }, waitB)),
  );
  await mailbox.projectTagged(
    accountId,
    device,
    waitB,
    { ...pending, jobId: jobB, requestId: "request-b" },
    tag,
  );
  wake();
  await waitFor(() => {
    expect(approvals.inline).toEqual({ job: jobB, fence: 1 });
  });
  expect(await screen.findByRole("button", { name: "拒否" })).toBeTruthy();
  expect(screen.queryByText(SAVE_STALLED_NOTICE)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

// Rework 3 (t432 P3): the gate's inverse ordering. A's save is still pending when B is bound; A times out later.
test("B1 (t432): a late save timeout of request A does not speak on request B", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  const jobB = hex(9);
  const waitB: JobOutcome = { ...wait, job_id: jobB };
  open();
  const denyA = await ready(await screen.findByRole<HTMLButtonElement>("button", { name: "拒否" }));
  const stall = stallTransactions("never");
  try {
    denyA.click();
    await expect.poll(() => stall.stalled).toBe(1);
  } finally {
    stall.restore();
  }
  mocks.outcome.mockImplementation((_account, id) =>
    Promise.resolve(outcomeFor(id, { ...wait, approval: { fence: 2, deadline } }, waitB)),
  );
  await mailbox.projectTagged(
    accountId,
    device,
    waitB,
    { ...pending, jobId: jobB, requestId: "request-b" },
    tag,
  );
  wake();
  await waitFor(() => {
    expect(approvals.inline).toEqual({ job: jobB, fence: 1 });
  });
  const denyB = await screen.findByRole<HTMLButtonElement>("button", { name: "拒否" });
  // A's save times out while B is shown.
  await waitFor(
    () => {
      expect(denyB.disabled).toBe(false);
    },
    { timeout: 4000 },
  );
  expect(stall.aborts).toBe(1);
  expect(mocks.wake).not.toHaveBeenCalled();
  expect(screen.queryByText(SAVE_STALLED_NOTICE)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

const MOVED =
  "この要求は受付の状態が変わったため、ここでは出せなくなりました。承認待ちがあれば、上のリンクから確かめてください。";

test.each([
  ["a later fence (another device deferred again)", { ...wait, approval: { fence: 2, deadline } }],
  ["another deadline", { ...wait, approval: { fence: 1, deadline: deadline + 60 } }],
])(
  "t424 F1: a shown form whose outcome moves to %s is withdrawn while the old row is still projected",
  async (_case, moved) => {
    const { mailbox, open } = await setup();
    await mailbox.projectTagged(accountId, device, wait, pending, tag);
    open();
    await screen.findByRole("button", { name: "拒否" });
    expect(approvals.inline).toEqual({ job, fence: 1 });
    // The server moved on; this device has not projected the change yet (the fence-1 row stays).
    mocks.outcome.mockResolvedValue(moved);
    const before = mocks.outcome.mock.calls.length;
    wake();
    await waitFor(() => {
      expect(form()).toBeNull();
    });
    expect(mocks.outcome.mock.calls.length).toBeGreaterThan(before);
    expect(screen.queryByRole("button", { name: "拒否" })).toBeNull();
    expect(approvals.inline).toBeUndefined();
    expect(screen.getByText(MOVED)).toBeTruthy();
    expect((await mailbox.read(ids))?.phase).toBe("ready");
    // The same stale row is not offered again on the next reads.
    wake();
    await pause();
    wake();
    await pause();
    expect(form()).toBeNull();
    expect(approvals.inline).toBeUndefined();
  },
);

test("t424 F2: a read started before a save does not bring the buttons back after it", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  const deny = await screen.findByRole("button", { name: "拒否" });
  // Hold the next refresh's server read; the save's own outcome check answers at once.
  const held = Promise.withResolvers<JobOutcome>();
  mocks.outcome.mockImplementationOnce(() => held.promise);
  wake();
  await waitFor(() => {
    expect(mocks.outcome).toHaveBeenCalledTimes(2);
  });
  await pause();
  await userEvent.setup().click(deny);
  expect(await screen.findByText("判断を保存しました。共有の確認を待っています。")).toBeTruthy();
  expect(await mailbox.read(ids)).toMatchObject({
    phase: "submitted",
    selection: { action: "deny" },
  });
  held.resolve(wait);
  await pause();
  await pause();
  expect(screen.queryByRole("button", { name: "拒否" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^つなぐ/u })).toBeNull();
  expect(screen.getByText("判断を保存しました。共有の確認を待っています。")).toBeTruthy();
  expect(mocks.wake).toHaveBeenCalledOnce();
});

test("t424 F3: the deny result says the URI was usable when checked, not that it still is", async () => {
  const { mailbox, open, result } = await setup();
  result.mockResolvedValue({ kind: "denied", unspent: true });
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  await screen.findByRole("region", { name: FORM });
  const done: JobOutcome = { job_id: job, state: "completed", session_applied: false };
  mocks.outcome.mockResolvedValue(done);
  wake();
  expect(
    await screen.findByText("結果を確かめた時点では、この URI はまだ使える状態でした。"),
  ).toBeTruthy();
  expect(screen.queryByText("この URI は、まだ使える状態のままです。")).toBeNull();
});

test("t424 F2: a mailbox snapshot read before a save is discarded when it arrives after the save", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  open();
  const deny = await screen.findByRole("button", { name: "拒否" });
  // The next refresh reads the mailbox now (still ready) but hands the rows over only when released.
  const gate = Promise.withResolvers<void>();
  const spy = vi
    .spyOn(SharedMailbox.prototype, "list")
    .mockImplementationOnce(async (...[account, owner]: Parameters<SharedMailbox["list"]>) => {
      // The spy is used up: this read goes to the real mailbox.
      const rows: SharedApprovalRow[] = await mailbox.list(account, owner);
      await gate.promise;
      return rows;
    });
  wake();
  await waitFor(() => {
    expect(spy).toHaveBeenCalled();
  });
  await pause();
  await userEvent.setup().click(deny);
  expect(await screen.findByText("判断を保存しました。共有の確認を待っています。")).toBeTruthy();
  gate.resolve();
  await pause();
  await pause();
  expect(screen.queryByRole("button", { name: "拒否" })).toBeNull();
  expect(screen.getByText("判断を保存しました。共有の確認を待っています。")).toBeTruthy();
  expect(await mailbox.read(ids)).toMatchObject({
    phase: "submitted",
    selection: { action: "deny" },
  });
});

const LOST = "先に判断が保存されていたため、この操作は保存されませんでした。";

type Winner = (context: Awaited<ReturnType<typeof setup>>) => Promise<unknown>;
const confirmWins: Winner = async ({ account }) => {
  const confirm = render(SharedConfirmation, { account, job });
  await userEvent
    .setup()
    .click(await within(confirm.container).findByRole("button", { name: "拒否" }));
};
const deviceWins: Winner = ({ mailbox }) =>
  mailbox.project(accountId, device, wait, pending, otherDevice, new AbortController().signal);

test.each([
  [
    "a deny saved on /confirm in this device",
    confirmWins,
    { phase: "submitted", selection: { action: "deny" } },
    1,
  ],
  ["a choice accepted on another device", deviceWins, { phase: "accepted", other: true }, 0],
] as const)(
  "t427: after the inline save loses to %s, a held ready snapshot cannot bring the buttons back",
  async (_case, win, expected, wakes) => {
    const context = await setup();
    const { mailbox, open } = context;
    await mailbox.projectTagged(accountId, device, wait, pending, tag);
    open();
    const inline = await screen.findByRole("region", { name: FORM });
    const connect = within(inline).getByRole("button", { name: /^つなぐ（最小）/u });
    // A refresh captures the ready row and is held.
    const captured = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(SharedMailbox.prototype, "list").mockImplementationOnce(
      async (...[account, owner]: Parameters<SharedMailbox["list"]>) => {
        const rows: SharedApprovalRow[] = await mailbox.list(account, owner);
        expect(rows[0]?.phase).toBe("ready");
        captured.resolve();
        await release.promise;
        return rows;
      },
    );
    wake();
    await captured.promise;
    // Another surface wins first.
    await win(context);
    await waitFor(async () => {
      expect(await mailbox.read(ids)).toMatchObject(expected);
    });
    // The older inline button loses and says only that.
    await userEvent.setup().click(connect);
    expect(await within(inline).findByText(LOST)).toBeTruthy();
    expect(within(inline).queryByRole("button", { name: "拒否" })).toBeNull();
    // The held refresh now delivers its older ready snapshot.
    release.resolve();
    await pause();
    await pause();
    expect(within(inline).queryByRole("button", { name: "拒否" })).toBeNull();
    expect(within(inline).queryByRole("button", { name: /^つなぐ/u })).toBeNull();
    expect(within(inline).getByText(LOST)).toBeTruthy();
    expect(await mailbox.read(ids)).toMatchObject(expected);
    expect(mocks.wake).toHaveBeenCalledTimes(wakes);
    // Later reads keep the later phase too.
    wake();
    await pause();
    expect(within(inline).queryByRole("button", { name: "拒否" })).toBeNull();
  },
);

test("t427: the first failed outcome read never verifies an otherwise matching row", async () => {
  const { mailbox, open } = await setup();
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  mocks.outcome.mockRejectedValueOnce(new Error("read failed"));
  open();
  await waitFor(() => {
    expect(mocks.outcome).toHaveBeenCalledOnce();
  });
  await pause();
  expect(form()).toBeNull();
  expect(approvals.inline).toBeUndefined();
  wake();
  expect(await screen.findByRole("region", { name: FORM })).toBeTruthy();
});
