/* oxlint-disable typescript/no-unsafe-type-assertion -- only the account fields used by the page-side save */
/* oxlint-disable import/max-dependencies -- one real mailbox, real diagnostics and the stall harness */
// t464: the server check before a pressed decision is saved. When it fails or times out nothing is written, and the
// caller gets a distinct error (not the generic save failure, and not the storage stall). A press writes the
// confirmation-outcome rows through the diagnostics it is given.
import type { JobOutcome } from "@rime/api-types";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { ApiFailure } from "../api/error.ts";
import { connectSecretTag } from "../signer/connect-tag.ts";
import { freshFactory, hex, stallTransactions, tab } from "../storage/test-support.ts";
import { approvalFixture, seedCurrentAccount } from "../storage/test-job-support.ts";
import { isStorageStalled } from "../storage/index.ts";
import type { ApprovalPending } from "../sync/shared-types.ts";
import { displayHash } from "../sync/shared-wire.ts";
import { WorkerDiagnostics } from "../worker/diagnostics.ts";
import { SharedMailbox } from "../worker/shared-mailbox.ts";
import type { Account } from "./account-flow.ts";
import {
  isOutcomeUnavailable,
  OutcomeUnavailableError,
  PRESS_OUTCOME_MS,
  submitSharedChoice,
} from "./shared-choice.ts";

const accountId = hex(1);
const device = hex(2);
const job = hex(3);
const tag = connectSecretTag("secret");
const display = { appName: "app", method: "connect" };
const wait: JobOutcome = {
  job_id: job,
  state: "awaiting_approval",
  approval: { fence: 1, deadline: 2000 },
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
const selection = { action: "once", template: "minimal" } as const;

afterEach(() => {
  vi.restoreAllMocks();
});

async function setup(request: () => Promise<JobOutcome>) {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, device, accountId);
  const mailbox = approvalFixture(db);
  await mailbox.projectTagged(accountId, device, wait, pending, tag);
  const form = await mailbox.read({ account: accountId, device, job });
  if (form === undefined) throw new Error("the row was not projected");
  const account = {
    accountId,
    key: { publicKey: device },
    rt: { db },
    api: { now: () => 1000, withSignal: () => ({ request, protocol: 2 }) },
  } as unknown as Account;
  const diagnostics = new WorkerDiagnostics(db);
  const saved = vi.fn<() => void>();
  return { db, mailbox, form, account, diagnostics, saved };
}

/** What a caller sees: the error the press ended with. */
function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("the press did not fail");
    },
    (error: unknown) => error,
  );
}

test("a timed-out server check writes nothing, says so with a distinct error, and keeps the row ready", async () => {
  const request = vi.fn<() => Promise<JobOutcome>>(() => Promise.reject(new ApiFailure("network")));
  const { mailbox, form, account, diagnostics, saved } = await setup(request);
  const timeouts: number[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    timeouts.push(ms);
    return AbortSignal.abort();
  });
  const error = await failure(submitSharedChoice(account, form, selection, saved, diagnostics));
  expect(error).toBeInstanceOf(OutcomeUnavailableError);
  expect(isOutcomeUnavailable(error)).toBe(true);
  expect(isStorageStalled(error)).toBe(false);
  expect(timeouts).toEqual([PRESS_OUTCOME_MS]);
  expect(saved).not.toHaveBeenCalled();
  expect((await mailbox.read({ account: accountId, device, job }))?.phase).toBe("ready");
  await diagnostics.flush();
  const rows = await diagnostics.read();
  expect(rows).toMatchObject([
    { event: "confirmation-outcome-started", job },
    { event: "confirmation-outcome", job, result: "timeout", http: "unknown" },
  ]);
  expect(rows.find(({ event }) => event === "confirmation-outcome")?.attempt).toBe(
    rows[0]?.attempt,
  );
});

test("a server check that fails fast is the same distinct error, with its own row", async () => {
  const { mailbox, form, account, diagnostics, saved } = await setup(() =>
    Promise.reject(new ApiFailure("forbidden", 403)),
  );
  const error = await failure(submitSharedChoice(account, form, selection, saved, diagnostics));
  expect(isOutcomeUnavailable(error)).toBe(true);
  expect(saved).not.toHaveBeenCalled();
  expect((await mailbox.read({ account: accountId, device, job }))?.phase).toBe("ready");
  await diagnostics.flush();
  expect(await diagnostics.read()).toMatchObject([
    { event: "confirmation-outcome-started", job },
    { event: "confirmation-outcome", job, result: "failed", http: "4xx" },
  ]);
});

test("a press without diagnostics still fails the same way and writes no rows", async () => {
  const { form, account, diagnostics, saved } = await setup(() =>
    Promise.reject(new ApiFailure("network")),
  );
  const error = await failure(submitSharedChoice(account, form, selection, saved));
  expect(isOutcomeUnavailable(error)).toBe(true);
  await diagnostics.flush();
  expect(await diagnostics.read()).toEqual([]);
});

test("a storage stall after a good check is still the stall, not the outcome error", async () => {
  const { form, account, saved } = await setup(() => Promise.resolve(wait));
  const stall = stallTransactions("never");
  try {
    const error = await failure(submitSharedChoice(account, form, selection, saved));
    expect(isStorageStalled(error)).toBe(true);
    expect(isOutcomeUnavailable(error)).toBe(false);
    expect(saved).not.toHaveBeenCalled();
  } finally {
    stall.restore();
  }
});

test("any other save failure keeps its own error", async () => {
  const { form, account, saved } = await setup(() => Promise.resolve(wait));
  const boom = new Error("boom");
  vi.spyOn(SharedMailbox.prototype, "submit").mockRejectedValue(boom);
  expect(await failure(submitSharedChoice(account, form, selection, saved))).toBe(boom);
  expect(saved).not.toHaveBeenCalled();
});
