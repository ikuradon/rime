import type { PermissionLog } from "../sync/index.ts";
import type { Jobs } from "./jobs.ts";
import { outcomeOf, permissionsFor } from "./ledger.ts";

/**
 * Settles the unfinished connections of an app as its next request does. The empty IDs match no request.
 * As there, `reconcileOutbound` also settles outbound connections of other apps, each by its own evidence.
 * Returns the job IDs of this app's connections that were still unfinished although the server answered for them: a
 * first reply or an append was lost, or the answer does not match the log. They are tried once more, but the caller must
 * not build on the old permissions. Throws when the server could not be asked.
 */
export async function settleConnections(
  log: PermissionLog,
  jobs: Jobs,
  client: string,
): Promise<string[]> {
  const asker = { client, requestId: "", requestHash: "", jobId: "" };
  const snapshot = await permissionsFor(log, jobs, 0, asker, true);
  const answered: string[] = [];
  /* oxlint-disable eslint/no-await-in-loop */
  for (const { record, version } of snapshot.pending.values()) {
    if (
      record.kind === "decision" &&
      record.client === client &&
      record.effect?.kind === "connect" &&
      (await outcomeOf(jobs, snapshot, record, version)) !== undefined
    )
      answered.push(record.jobId);
  }
  /* oxlint-enable eslint/no-await-in-loop */
  if (answered.length > 0) await permissionsFor(log, jobs, 0, asker, true);
  return answered;
}
