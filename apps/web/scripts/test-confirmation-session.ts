// Replaces the server/cryptographic session only in the Chromium notification fixture.
import type { JobOutcome } from "@rime/api-types";
import type { Jobs } from "../src/lib/signer/jobs.ts";
import { approvalKey, emptySharedState } from "../src/lib/sync/shared-state.ts";
import type { ApprovalPending } from "../src/lib/sync/shared-types.ts";
import { displayHash } from "../src/lib/sync/shared-wire.ts";
import type { PermissionSnapshot } from "../src/lib/sync/types.ts";
import type { SharedSession } from "../src/lib/worker/shared-worker.ts";
import {
  Connection,
  acquireRegistration,
  bindDeviceKeyToAccount,
  completeRegistration,
  observeCurrentDevice,
  saveDeviceKey,
  savePairingIdentity,
} from "../src/lib/storage/index.ts";
import { webOrigin } from "../src/lib/account/recovery-runtime.ts";
import { runtime } from "../src/lib/worker/session-runtime.ts";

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

async function seedCurrent(origin: string): Promise<void> {
  const db = new Connection();
  try {
    if (await observeCurrentDevice(db, origin, { key: device, account })) return;
    const lease = await acquireRegistration(db, { kind: "join", origin, expected: null });
    try {
      const { writer } = lease;
      // The fixture supplies the verified session and never opens this key material.
      await saveDeviceKey(writer, device, Uint8Array.of(1));
      await bindDeviceKeyToAccount(writer, device, account);
      const pair = {
        enrollmentId: "1".repeat(64),
        pairId: "2".repeat(64),
        groupKey: "3".repeat(64),
      };
      await savePairingIdentity(writer, origin, device, {
        accountId: account,
        senderKey: device,
        anchor: Uint8Array.of(1),
        user: pair,
        signer: pair,
      });
      await completeRegistration(writer, origin, device);
    } finally {
      await lease.end();
    }
  } finally {
    db.close();
  }
}

export function openSharedSession(here: string) {
  const origin = here.startsWith("http:") ? webOrigin : here;
  let seeded: Promise<void> | undefined;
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
  return async (): Promise<SharedSession> => {
    await (seeded ??= seedCurrent(origin));
    // Like the product session, the reference observed on the worker's connection at open is the
    // one a later job fence uses.
    const rt = await runtime(here);
    const current = await observeCurrentDevice(rt.db, rt.origin, { key: device, account });
    return {
      account,
      device,
      ...(current === undefined ? {} : { current }),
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
    };
  };
}
