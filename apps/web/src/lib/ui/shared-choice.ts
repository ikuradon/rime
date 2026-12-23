/**
 * The one page-side write of a shared approval choice (v2), used by the confirmation page (`/confirm`): check the
 * server outcome, compare-and-set the device's mailbox row from `ready` to `submitted` (`SharedMailbox.submit`), then
 * wake the worker with `approval.resume`. The worker alone appends `approval_choice`, writes the decision and answers
 * the app. A page never does.
 */
import type { SharedSelection } from "../signer/shared-proposal.ts";
import { SharedMailbox, type SharedApprovalRow } from "../worker/shared-mailbox.ts";
import type { WorkerDiagnostics } from "../worker/diagnostics.ts";
import type { Account } from "./account-flow.ts";
import { settleOnStall } from "../storage/index.ts";
import { approvalOutcome, currentForm, wakeApproval } from "./shared-navigation.ts";
import { storageWatchdog } from "./storage-stall.ts";

/**
 * The server check that must come before the save did not answer in time or failed. Nothing was written: the check
 * runs before `mailbox.submit` starts, so this is true by code order. It says nothing about why the server was slow.
 */
export class OutcomeUnavailableError extends Error {
  constructor(cause: unknown) {
    super("The server outcome check before saving failed", { cause });
    this.name = "OutcomeUnavailableError";
  }
}

export const isOutcomeUnavailable = (error: unknown): error is OutcomeUnavailableError =>
  error instanceof OutcomeUnavailableError;

/** Shown when the check before the save failed. States only what the code verified: nothing was saved. */
export const OUTCOME_UNAVAILABLE_NOTICE =
  "サーバに確かめられなかったため、判断は保存していません。もう一度お試しください。";

/**
 * How long a pressed decision waits for that check. The page's watcher keeps its own 4 s limit; the press may wait
 * longer because it is the user's action and the buttons stay busy. Below the worker's 12 s cutoff. A late answer is
 * still safe: `currentForm` checks the deadline after the wait and the mailbox compare-and-set checks the row.
 */
export const PRESS_OUTCOME_MS = 10_000;

/**
 * True only when this choice is stored (`saved` runs right then, before the worker is woken): saved by this call, or
 * already there from an earlier press whose save had an unknown end. False when the form is no longer current or
 * another choice was saved first. Throws `OutcomeUnavailableError` when the server
 * check before the save failed (nothing was written), and another error when the save failed.
 * B1: the save settles on its 2 s timeout (`settleOnStall`, with the 6 s watchdog behind it) with
 * `StorageStalledError`; its outcome is then unknown (the write may still commit), so callers must say that saving
 * could not be confirmed. A retry is refused by the mailbox if another choice is stored by then.
 */
export async function submitSharedChoice(
  account: Account,
  form: SharedApprovalRow,
  selection: SharedSelection,
  saved: () => void,
  diagnostics?: WorkerDiagnostics,
): Promise<boolean> {
  const observed = await approvalOutcome(account, form.job, diagnostics, PRESS_OUTCOME_MS).catch(
    (error: unknown) => {
      throw new OutcomeUnavailableError(error);
    },
  );
  if (!currentForm(form, observed, account.api.now())) return false;
  const mailbox = new SharedMailbox(account.rt.db);
  const saving = settleOnStall("mailbox-submit", (signal) =>
    mailbox.submit(form, selection, account.api.now(), signal),
  );
  if (!(await storageWatchdog(saving))) return false;
  saved();
  await wakeApproval({ type: "approval.resume", account: form.account, job: form.job });
  return true;
}
