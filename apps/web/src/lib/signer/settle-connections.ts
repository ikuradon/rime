import type { PermissionLog } from "../sync/index.ts";
import { isApiError, type Jobs } from "./jobs.ts";
import { permissionsFor } from "./ledger.ts";

/**
 * Settles the unfinished connections of an app as its next request does. The empty IDs match no request.
 * Throws when the server could not be asked. `reconcileOutbound` does not tell, so its remaining jobs are asked for here.
 */
export async function settleConnections(
  log: PermissionLog,
  jobs: Jobs,
  client: string,
): Promise<void> {
  const asker = { client, requestId: "", requestHash: "", jobId: "" };
  const { pending } = await permissionsFor(log, jobs, 0, asker, true);
  /* oxlint-disable eslint/no-await-in-loop */
  for (const { record } of pending.values()) {
    if (record.kind !== "decision" || record.client !== client || record.outbound === undefined)
      continue;
    await jobs.outcome(record.jobId).catch((error: unknown) => {
      // Private outbound jobs are only visible to the device that started them.
      if (!isApiError(error, "not_found")) throw error;
    });
  }
  /* oxlint-enable eslint/no-await-in-loop */
}
