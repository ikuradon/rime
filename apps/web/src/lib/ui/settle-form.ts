/** The request that was opened without a press on it. Its form holds the decision buttons for a moment. */
let opened: string | undefined;

/** Say so before the move to the confirmation: a tap meant for the page before must not decide the request. */
export function settleForm(job: string | undefined): void {
  opened = job;
}

/** True once for the form of that request. */
export function takeOpened(job: string): boolean {
  if (opened !== job) return false;
  opened = undefined;
  return true;
}
