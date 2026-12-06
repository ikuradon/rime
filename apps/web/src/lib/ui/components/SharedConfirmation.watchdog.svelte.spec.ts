/* oxlint-disable typescript/no-unsafe-type-assertion -- only the account fields used by the component */
/* oxlint-disable import/max-dependencies -- the real component over a stalled fake database */
// oxlint-disable eslint/max-lines-per-function -- each case walks one stalled decision on the real component
// B1 (option B): the UI watchdog over the confirmation's save. The storage wrapper (`settleOnStall`) is replaced
// by a pass-through here, so a save that never settles is caught only by the watchdog.
import type { JobOutcome } from "@rime/api-types";
import { cleanup, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { SharedMailbox } from "../../storage/shared-mailbox.ts";
import { approvalFixture, seedCurrentAccount } from "../../storage/test-job-support.ts";
import { freshFactory, hex, tab } from "../../storage/test-support.ts";
import { displayHash } from "../../sync/shared-wire.ts";
import type { Account } from "../account-flow.ts";
import type * as SharedNavigation from "../shared-navigation.ts";
import type * as Storage from "../../storage/index.ts";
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
vi.mock("../../storage/index.ts", async (original) => ({
  ...(await original<typeof Storage>()),
  settleOnStall: <T>(_op: string, work: (signal: AbortSignal) => Promise<T>) =>
    work(new AbortController().signal),
}));
vi.mock("../shared-navigation.ts", async (original) => ({
  ...(await original<typeof SharedNavigation>()),
  approvalOutcome: mocks.outcome,
  wakeApproval: mocks.wake,
}));
const { default: SharedConfirmation } = await import("./SharedConfirmation.svelte");

beforeEach(() => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  mocks.outcome.mockResolvedValue(wait);
});
afterEach(() => {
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
