/**
 * The one page-side write of a shared approval choice (v2). The confirmation page (`/confirm`) and the connect sheet's
 * inline approval (docs/ui-sheets.md 4.5) both use it: check the server outcome, compare-and-set the device's mailbox
 * row from `ready` to `submitted` (`SharedMailbox.submit`), then wake the worker with `approval.resume`. The worker
 * alone appends `approval_choice`, writes the decision and answers the app. A page never does.
 */
import type { SharedSelection } from "../signer/shared-proposal.ts";
import { SharedMailbox, type SharedApprovalRow } from "../worker/shared-mailbox.ts";
import type { WorkerDiagnostics } from "../worker/diagnostics.ts";
import type { Account } from "./account-flow.ts";
import { settleOnStall } from "../storage/index.ts";
import { approvalOutcome, currentForm, wakeApproval } from "./shared-navigation.ts";
import { storageWatchdog } from "./storage-stall.ts";

/**
 * True only when this call saved the choice (`saved` runs right then, before the worker is woken). False when the
 * form is no longer current or another surface saved a choice first. Throws when the outcome or the save failed.
 * B1: the save settles on its 2 s timeout (`settleOnStall`, with the 6 s watchdog behind it) with
 * `StorageStalledError`; its outcome is then unknown (the write may still commit), so callers must say that saving
 * could not be confirmed. A retry is refused by the mailbox unless the row is still `ready`.
 */
export async function submitSharedChoice(
  account: Account,
  form: SharedApprovalRow,
  selection: SharedSelection,
  saved: () => void,
  diagnostics?: WorkerDiagnostics,
): Promise<boolean> {
  const observed = await approvalOutcome(account, form.job, diagnostics);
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
