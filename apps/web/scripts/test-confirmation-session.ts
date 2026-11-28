// Replaces the server/cryptographic session only in the Chromium notification fixture.
import type { JobOutcome } from "@rime/api-types";
import type { Jobs } from "../src/lib/signer/jobs.ts";
import { approvalKey, emptySharedState } from "../src/lib/sync/shared-state.ts";
import type { ApprovalPending } from "../src/lib/sync/shared-types.ts";
import { displayHash } from "../src/lib/sync/shared-wire.ts";
import type { PermissionSnapshot } from "../src/lib/sync/types.ts";
import type { SharedSession } from "../src/lib/worker/shared-worker.ts";

const account = "c".repeat(64);
const device = "e".repeat(64);
const now = () => Math.floor(Date.now() / 1000);
const unexpected = () => Promise.reject(new Error("a waiting approval cannot write to the server"));

function pendingApproval(job: string): ApprovalPending {
  const display = { appName: "safe", method: "connect" } as const;
  return {
    kind: "approval_pending",
    jobId: job,
    approvalFence: 1,
    client: "a".repeat(64),
    requestHash: "b".repeat(64),
    requestId: "fixture",
    display,
    displayHash: displayHash(display),
    expiryResponseEventId: "f".repeat(64),
    validUntilMax: now() + 300,
  };
}

export function openSharedSession(origin: string) {
  const shared = emptySharedState();
  const outcome = (job: string): Promise<JobOutcome> => {
    const record = pendingApproval(job);
    shared.pendingApprovals.set(approvalKey(record), {
      author: device,
      originSeq: 1,
      createdAt: now(),
      record,
    });
    return Promise.resolve({
      job_id: job,
      state: "awaiting_approval",
      approval: { fence: 1, deadline: now() + 300 },
      session_applied: false,
    });
  };
  const snapshot = { shared, members: [device], lastNarrowing: () => 0, pending: new Map() };
  return (): Promise<SharedSession> =>
    Promise.resolve({
      account,
      device,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this fixture only reads the job outcome
      jobs: { api: { origin, now }, outcome } as unknown as Jobs,
      log: {
        appendDecision: unexpected,
        issueBunkerSecret: unexpected,
        rotateEpoch: unexpected,
        catchUp: () =>
          Promise.resolve({
            result: "current",
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the pending approval projection is used
            snapshot: snapshot as unknown as PermissionSnapshot,
          }),
      },
      run: unexpected,
      close() {},
    });
}
