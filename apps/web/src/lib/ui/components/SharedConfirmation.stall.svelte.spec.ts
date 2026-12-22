/* oxlint-disable typescript/no-unsafe-type-assertion -- only the account fields used by the component */
/* oxlint-disable import/max-dependencies, eslint/max-lines -- the real component over a stalled fake database */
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
  holdReadwrites,
  stallTransactions,
  tab,
  type TransactionStall,
} from "../../storage/test-support.ts";
import { displayHash } from "../../sync/shared-wire.ts";
import type { Account } from "../account-flow.ts";
import type * as SharedNavigation from "../shared-navigation.ts";
import {
  EXPIRY_CLASSIFY_MS,
  READ_STALLED_NOTICE,
  SAVE_STALLED_NOTICE,
  SUBMIT_WATCHDOG_MS,
} from "../storage-stall.ts";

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
  expired: vi.fn<() => Promise<boolean>>(() => Promise.resolve(false)),
}));
vi.mock("$app/paths", () => ({ resolve: (url: string) => url }));
vi.mock("../shared-navigation.ts", async (original) => ({
  ...(await original<typeof SharedNavigation>()),
  approvalOutcome: mocks.outcome,
  wakeApproval: mocks.wake,
  endResult: mocks.expired,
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

async function setup(beforeRender?: () => void) {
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
  beforeRender?.();
  render(SharedConfirmation, { account, job });
  return { mailbox };
}

/** A decision button once the page's probe of the main database has committed (B1, t443: disabled until then). */
async function decision(name: string | RegExp): Promise<HTMLButtonElement> {
  const button = await screen.findByRole<HTMLButtonElement>("button", { name });
  await vi.waitFor(() => {
    expect(button.disabled).toBe(false);
  });
  return button;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const mainReadwrite = (mode: IDBTransactionMode, name: string): boolean =>
  mode === "readwrite" && name === "rime";

/** The main database's readwrites run, but their commit events wait for `release()` (WebKit, behind a holder). */
function holdMainCommits(): TransactionStall {
  return stallTransactions("late", mainReadwrite);
}

/** Count the main database's readwrites from now on (none is stalled). */
function countMainReadwrites(): { readonly count: number; stall: TransactionStall } {
  let count = 0;
  const counting = stallTransactions("never", (mode, name) => {
    if (mainReadwrite(mode, name)) count += 1;
    return false;
  });
  return {
    get count() {
      return count;
    },
    stall: counting,
  };
}

/** Whether a decision button was ever enabled from now on. */
function watchDecisions(): { enabled: boolean; stop(): void } {
  const seen = { enabled: false };
  const check = (): void => {
    seen.enabled ||= screen
      .queryAllByRole<HTMLButtonElement>("button")
      .some(
        (button) => /拒否|つなぐ|今回だけ|今後自動/u.test(button.textContent) && !button.disabled,
      );
  };
  const observer = new MutationObserver(check);
  observer.observe(document.body, { attributes: true, childList: true, subtree: true });
  return {
    get enabled() {
      return seen.enabled;
    },
    stop: () => {
      observer.disconnect();
    },
  };
}

function buttons(): HTMLButtonElement[] {
  return screen.getAllByRole<HTMLButtonElement>("button");
}

test("a readwrite that never settles frees the buttons and says saving could not be confirmed", async () => {
  await setup();
  const reject = await decision("拒否");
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
  const reject = await decision("拒否");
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

// Rework 1 (t430 P2-1): the server-verified end of the approval does not wait for the mailbox.
test("a closed outcome shows during a storage stall without waiting for the mailbox", async () => {
  await setup();
  await decision("拒否");
  // Every transaction stalls from now on; the server says the approval is closed.
  stall = stallTransactions("never", () => true);
  mocks.outcome.mockResolvedValue({ ...wait, state: "closed" });
  globalThis.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
  expect(
    (await screen.findByText("終了しました", {}, { timeout: 1000 })).getAttribute("role"),
  ).toBe("status");
  expect(screen.queryByText(READ_STALLED_NOTICE)).toBeNull();
  expect(screen.queryByRole("button", { name: "拒否" })).toBeNull();
});

test(
  "a completed outcome says the result is unconfirmed when reading the history never settles",
  { timeout: 15_000 },
  async () => {
    await setup();
    await decision("拒否");
    mocks.expired.mockReturnValue(new Promise(() => {}));
    mocks.outcome.mockResolvedValue({
      ...wait,
      state: "completed",
      response_event_id: hex(7),
    });
    globalThis.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    expect(
      await screen.findByText(
        "承認か拒否かは、まだ確認できていません",
        {},
        { timeout: EXPIRY_CLASSIFY_MS + 2000 },
      ),
    ).toBeTruthy();
  },
);

test("the save notice stays when a retry declines to write", async () => {
  await setup();
  const reject = await decision("拒否");
  stall = stallTransactions("never");
  const user = userEvent.setup();
  await user.click(reject);
  expect((await screen.findByRole("alert", {}, { timeout: 4000 })).textContent).toBe(
    SAVE_STALLED_NOTICE,
  );
  stall.restore();
  stall = undefined;
  // The retry is refused by the mailbox (for example the row is no longer ready): nothing was confirmed.
  const submit = vi.spyOn(SharedMailbox.prototype, "submit").mockResolvedValue(false);
  await user.click(screen.getByRole("button", { name: "拒否" }));
  await vi.waitFor(() => {
    expect(submit).toHaveBeenCalledTimes(1);
  });
  expect(screen.getByRole("alert").textContent).toBe(SAVE_STALLED_NOTICE);
});

// B1 (t442 option 5): a frozen client holds the main database (WebKit runs one readwrite at a time per database).
// Reads still work, so the request renders; the probe at load must keep the decision buttons from pretending to save.
test("when the main database's readwrites stall at load, the page says so within 3 s and enables no decision", async () => {
  const started = performance.now();
  await setup(() => {
    stall = holdReadwrites("rime");
  });
  const alert = await screen.findByRole("alert", {}, { timeout: 3000 });
  expect(performance.now() - started).toBeLessThan(3000);
  expect(alert.textContent).toBe(READ_STALLED_NOTICE);
  const decisions = [
    screen.getByRole<HTMLButtonElement>("button", { name: /つなぐ/u }),
    screen.getByRole<HTMLButtonElement>("button", { name: "拒否" }),
  ];
  expect(decisions.map((button) => button.disabled)).toEqual([true, true]);
  await userEvent.setup().click(decisions[1] as HTMLButtonElement);
  expect(screen.queryByText(SAVE_STALLED_NOTICE)).toBeNull();
});

test("with healthy storage the probe changes nothing: the decisions stay enabled and no notice shows", async () => {
  await setup();
  const reject = await screen.findByRole<HTMLButtonElement>("button", { name: "拒否" });
  await new Promise((resolve) => {
    setTimeout(resolve, 300);
  });
  expect(reject.disabled).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
});

// B1 (t443 rework, C): the decisions start disabled while the probe has not answered, and a press starts no save.
test("while the probe has not answered, the decisions are disabled, no notice shows, and a press saves nothing", async () => {
  await setup(() => {
    stall = holdMainCommits();
  });
  const reject = await screen.findByRole<HTMLButtonElement>("button", { name: "拒否" });
  expect(reject.disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /つなぐ/u }).disabled).toBe(true);
  expect(screen.queryByRole("alert")).toBeNull();
  await userEvent.setup().click(reject);
  // Only the probe's readwrite: the press started no save behind it.
  expect(stall?.stalled).toBe(1);
});

test("a page that opens hidden probes only once it is visible", async () => {
  let visibility: DocumentVisibilityState = "hidden";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  let probes: ReturnType<typeof countMainReadwrites> | undefined;
  await setup(() => {
    probes = countMainReadwrites();
    stall = probes.stall;
  });
  await sleep(500);
  expect(probes?.count).toBe(0);
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await decision("拒否");
  expect(probes?.count).toBe(1);
});

test("when the holder releases, the page probes again and offers the decisions only after a fresh read", async () => {
  await setup(() => {
    stall = holdMainCommits();
  });
  const alert = await screen.findByRole("alert", {}, { timeout: 3000 });
  expect(alert.textContent).toBe(READ_STALLED_NOTICE);
  const reads = vi.spyOn(SharedMailbox.prototype, "read");
  const watch = watchDecisions();
  try {
    stall?.release();
    const reject = await screen.findByRole<HTMLButtonElement>("button", { name: "拒否" });
    await vi.waitFor(
      () => {
        expect(reject.disabled).toBe(false);
      },
      { timeout: 3000 },
    );
    expect(reads).toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    watch.stop();
  }
});

test("when the request ended during the stall, the recovered page shows the end and never enables the old form", async () => {
  await setup(() => {
    stall = holdMainCommits();
  });
  await screen.findByRole("alert", {}, { timeout: 3000 });
  const watch = watchDecisions();
  try {
    mocks.outcome.mockResolvedValue({ ...wait, state: "closed" });
    stall?.release();
    await vi.waitFor(
      () => {
        expect(screen.queryByRole("button", { name: "拒否" })).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
      },
      { timeout: 3000 },
    );
    expect(watch.enabled).toBe(false);
  } finally {
    watch.stop();
  }
});
