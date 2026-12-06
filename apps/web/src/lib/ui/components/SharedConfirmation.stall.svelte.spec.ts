/* oxlint-disable typescript/no-unsafe-type-assertion -- only the account fields used by the component */
/* oxlint-disable import/max-dependencies -- the real component over a stalled fake database */
// oxlint-disable eslint/max-lines-per-function -- each case walks one stalled decision on the real component
// B1 (t420 section 5 items 1 and 5): the installed iOS PWA's IndexedDB can stop answering: a readwrite never fires
// complete, error or abort. Pressing a decision must not leave every button disabled without a word.
import type { JobOutcome } from "@rime/api-types";
import { cleanup, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { SharedMailbox } from "../../storage/shared-mailbox.ts";
import { approvalFixture, seedCurrentAccount } from "../../storage/test-job-support.ts";
import {
  freshFactory,
  hex,
  stallTransactions,
  tab,
  type TransactionStall,
} from "../../storage/test-support.ts";
import { displayHash } from "../../sync/shared-wire.ts";
import type { Account } from "../account-flow.ts";
import type * as SharedNavigation from "../shared-navigation.ts";
import { SAVE_STALLED_NOTICE, SUBMIT_WATCHDOG_MS } from "../storage-stall.ts";

const accountId = hex(1);
const device = hex(2);
const job = hex(3);
const deadline = 1_000_000;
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

let stall: TransactionStall | undefined;
beforeEach(() => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  mocks.outcome.mockResolvedValue(wait);
});
afterEach(() => {
  stall?.restore();
  stall = undefined;
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function setup() {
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
      validUntilMax: 3_000_000,
    },
    undefined,
    new AbortController().signal,
  );
  const account = {
    accountId,
    key: { publicKey: device },
    rt: { db },
    api: { now: () => 1000 },
    log: {},
  } as unknown as Account;
  render(SharedConfirmation, { account, job });
  return { mailbox };
}

function buttons(): HTMLButtonElement[] {
  return screen.getAllByRole<HTMLButtonElement>("button");
}

test("a readwrite that never settles frees the buttons and says saving could not be confirmed", async () => {
  await setup();
  const reject = await screen.findByRole("button", { name: "拒否" });
  stall = stallTransactions("never");
  const started = performance.now();
  await userEvent.setup().click(reject);
  const alert = await screen.findByRole("alert", {}, { timeout: 4000 });
  // The transaction layer settles on the 2 s timeout, well before the UI watchdog.
  expect(performance.now() - started).toBeLessThan(SUBMIT_WATCHDOG_MS);
  expect(alert.textContent).toBe(SAVE_STALLED_NOTICE);
  expect(alert.textContent).not.toContain("保存できませんでした");
  expect(stall.stalled).toBeGreaterThan(0);
  expect(stall.aborts).toBeGreaterThan(0);
  expect(buttons().every((button) => !button.disabled)).toBe(true);
  expect(mocks.wake).not.toHaveBeenCalled();
});

test("a late commit leaves the form submitted, and a second decision is not saved over it", async () => {
  const { mailbox } = await setup();
  const reject = await screen.findByRole("button", { name: "拒否" });
  stall = stallTransactions("late");
  const user = userEvent.setup();
  await user.click(reject);
  expect((await screen.findByRole("alert", {}, { timeout: 4000 })).textContent).toBe(
    SAVE_STALLED_NOTICE,
  );
  // The engine committed the first decision although the page gave up on it.
  const ids = { account: accountId, device, job };
  await expect.poll(async () => (await mailbox.read(ids))?.phase).toBe("submitted");
  expect((await mailbox.read(ids))?.selection).toEqual({ action: "deny" });
  // The buttons came back; another decision is refused because the row is no longer ready.
  const connect = screen.getByRole<HTMLButtonElement>("button", { name: /つなぐ/u });
  expect(connect.disabled).toBe(false);
  stall.release();
  stall.restore();
  stall = undefined;
  const submit = vi.spyOn(SharedMailbox.prototype, "submit");
  await user.click(connect);
  await vi.waitFor(() => {
    expect(submit).toHaveBeenCalledTimes(1);
  });
  await expect(submit.mock.results[0]?.value).resolves.toBe(false);
  expect((await mailbox.read(ids))?.selection).toEqual({ action: "deny" });
  expect(mocks.wake).not.toHaveBeenCalled();
});

test(
  "the UI watchdog frees the buttons when a save escapes the transaction layer",
  { timeout: 15_000 },
  async () => {
    await setup();
    const reject = await screen.findByRole("button", { name: "拒否" });
    // A promise that never settles, whatever its signal (not a transaction at all).
    vi.spyOn(SharedMailbox.prototype, "submit").mockReturnValue(new Promise(() => {}));
    const started = performance.now();
    await userEvent.setup().click(reject);
    expect(buttons().every((button) => button.disabled)).toBe(true);
    const alert = await screen.findByRole("alert", {}, { timeout: SUBMIT_WATCHDOG_MS + 2000 });
    expect(performance.now() - started).toBeGreaterThanOrEqual(SUBMIT_WATCHDOG_MS - 50);
    expect(alert.textContent).toBe(SAVE_STALLED_NOTICE);
    expect(buttons().every((button) => !button.disabled)).toBe(true);
  },
);
