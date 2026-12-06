/**
 * The connect sheet's inline approval (docs/ui-sheets.md 4.5, v2 only). Pure rules; the component
 * (`ConnectApproval.svelte`) reads the mailbox, the outcome and the log, and submits through `submitSharedChoice`.
 *
 * - A request is shown inline only for a mailbox row whose device-local `connectTag` equals the tag of the bunker
 *   secret this sheet shows. The service worker sets that tag only when this device deferred the connect job with
 *   that secret. A row without a tag, or with another one, is never shown here (it stays on the strip and `/confirm`).
 * - The result text claims a connection or a denial only from the verified log and the server outcome.
 */
import type { JobOutcome } from "@rime/api-types";
import { approvalKey, historyFromOutcome } from "../sync/shared-state.ts";
import type { PermissionSnapshot } from "../sync/types.ts";
import type { SharedApprovalRow } from "../worker/shared-mailbox.ts";

export interface BoundJob {
  readonly job: string;
  readonly fence: number;
}

/** The rows bound to this sheet: same account, a connect form, and the same secret tag. */
export function isBound(row: SharedApprovalRow, account: string, tag: string): boolean {
  return (
    row.account === account &&
    row.display.method === "connect" &&
    row.connectTag !== undefined &&
    row.connectTag === tag
  );
}

/**
 * The ready bound row to show next, the earliest deadline first. `settled` holds jobs this sheet already showed to
 * their end, so a finished job is not offered again.
 */
export function nextBound(
  rows: readonly SharedApprovalRow[],
  account: string,
  tag: string,
  now: number,
  settled: ReadonlySet<string>,
): SharedApprovalRow | undefined {
  return rows
    .filter(
      (row) =>
        isBound(row, account, tag) &&
        row.phase === "ready" &&
        row.deadline > now &&
        !settled.has(row.job),
    )
    .toSorted((a, b) => a.deadline - b.deadline || a.job.localeCompare(b.job))[0];
}

/**
 * What a completed job did, from the verified log only:
 * - `connected`: the decision for this job's approval at `fence` allowed the connection and consumed a secret, the log
 *   no longer lists this sheet's secret as unused, and the confirmed history for the server's response says the
 *   answer was a success. The snapshot never carries the consumed secret itself (`withoutSecret`; a checkpoint does
 *   not keep it either), only that the decision consumed one (`consumedSecret`). The job is this sheet's because the
 *   service worker tagged its row with this secret's tag for this fence (`isBound`), and a connect decision consumes
 *   the secret of its own request.
 * - `denied`: the decision for this job's approval at `fence` denied it. `unspent` is true only when the log still
 *   lists the secret as unused.
 * - `unknown`: anything else (the log is behind, or the job ended in another way).
 */
export type ConnectResult =
  | { kind: "connected" }
  | { kind: "denied"; unspent: boolean }
  | { kind: "unknown" };

// oxlint-disable-next-line eslint/complexity -- each verified fact is one condition of the same claim
export function connectResult(
  snapshot: PermissionSnapshot,
  outcome: JobOutcome,
  bound: BoundJob,
  secret: string,
): ConnectResult {
  if (outcome.state !== "completed" || outcome.job_id !== bound.job) return { kind: "unknown" };
  const pending = snapshot.shared?.pendingApprovals.get(
    approvalKey({ jobId: bound.job, approvalFence: bound.fence }),
  );
  if (pending === undefined) return { kind: "unknown" };
  const { client, requestId } = pending.record;
  const request = snapshot.currentRequest(client, requestId);
  const decision = request?.original;
  const source = decision?.approvalSource;
  if (
    decision === undefined ||
    decision.jobId !== bound.job ||
    source?.jobId !== bound.job ||
    source.approvalFence !== bound.fence
  )
    return { kind: "unknown" };
  if (decision.decision.kind === "deny")
    return { kind: "denied", unspent: snapshot.secrets.has(secret) };
  const saved = snapshot.shared?.history.get(bound.job);
  const confirmed =
    saved === undefined
      ? [...(snapshot.shared?.historyCandidates.values() ?? [])]
          .map((candidate) => historyFromOutcome(candidate, outcome))
          .find((found) => found !== undefined)
      : historyFromOutcome(saved, outcome);
  if (
    decision.decision.kind === "allow" &&
    decision.effect?.kind === "connect" &&
    request?.consumedSecret === true &&
    !snapshot.secrets.has(secret) &&
    confirmed?.record.kind === "job_history" &&
    confirmed.record.result === "ok"
  )
    return { kind: "connected" };
  return { kind: "unknown" };
}
