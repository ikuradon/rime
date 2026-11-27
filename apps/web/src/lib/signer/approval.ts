import type { JobClaim, Lease } from "@rime/api-types";
import type { SignerOptions } from "./index.ts";
import type { Jobs } from "./jobs.ts";
import { NoReply, type Approval, type ApprovalRequest } from "./request.ts";

const WAIT_SECONDS = 120;

export async function ask(
  jobs: Jobs,
  options: SignerOptions,
  job: JobClaim,
  client: string,
  request: ApprovalRequest["request"],
): Promise<Approval> {
  const { api, approve, accountId } = options;
  if (!approve) throw new NoReply();
  const controller = new AbortController();
  const deadline = Math.min(job.deadline, api.now() + WAIT_SECONDS);
  const decision = Promise.resolve().then(() =>
    approve(
      {
        accountId,
        jobId: job.job_id,
        client,
        deadline,
        request: { metadata: request.metadata, requestedPermissions: request.requestedPermissions },
      },
      controller.signal,
    ),
  );
  let lease: Lease = job.lease;

  try {
    /* oxlint-disable eslint/no-await-in-loop */
    while (api.now() < deadline && api.now() < lease.expires_at) {
      const after = Math.max(0, Math.min(deadline, lease.expires_at - 10) - api.now());
      const reply = await waitForDecision(decision, after);
      if (reply !== undefined) {
        if (api.now() >= deadline || api.now() >= lease.expires_at) throw new NoReply();
        job.lease = lease;
        return reply;
      }
      if (api.now() >= deadline) break;
      ({ lease } = await jobs.step(job.job_id, { step: "renew_lease", lease }, "renew_lease"));
    }
    /* oxlint-enable eslint/no-await-in-loop */
  } finally {
    controller.abort();
  }
  throw new NoReply();
}

async function waitForDecision(decision: Promise<Approval>, seconds: number) {
  const wait = Promise.withResolvers<undefined>();
  const timer = setTimeout(wait.resolve, 1000 * seconds, undefined);
  try {
    return await Promise.race([decision, wait.promise]);
  } finally {
    clearTimeout(timer);
  }
}
