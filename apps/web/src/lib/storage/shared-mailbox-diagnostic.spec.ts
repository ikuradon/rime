// oxlint-disable eslint/max-lines-per-function -- one projection sequence run under each diagnostic callback
// R1d-2: the diagnostic callback of `SharedMailbox.project` only reports the row it puts. Whether it is absent,
// records or throws, every projection returns the same result and leaves the same storage, in the same order.
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { JobOutcome } from "@rime/api-types";
import { displayHash } from "../sync/shared-wire.ts";
import { observeCurrentDevice } from "./current-device.ts";
import { SharedMailbox, type SharedApprovalRow } from "./shared-mailbox.ts";
import {
  approvalFixtureOrigin as origin,
  runTestJob,
  seedCurrentAccount,
} from "./test-job-support.ts";
import { freshFactory, hex, snapshotStorage, tab } from "./test-support.ts";

const account = hex(1);
const device = hex(2);
const job = hex(3);
const ids = { account, device, job };
const display = { appName: "E2E", method: "connect" };

function pending(fence: number) {
  return {
    kind: "approval_pending",
    jobId: job,
    approvalFence: fence,
    display,
    displayHash: displayHash(display),
    client: hex(4),
    requestId: "original",
    requestHash: hex(5),
    expiryResponseEventId: hex(6),
    validUntilMax: 3000,
  } as const;
}

function wait(fence: number, deadline = 2000): JobOutcome {
  return {
    job_id: job,
    state: "awaiting_approval",
    approval: { fence, deadline },
    session_applied: false,
  };
}

type Callback = (row: Pick<SharedApprovalRow, "fence" | "phase">) => void;

/** The same projections, with one diagnostic callback. Returns every result and the storage after each step. */
async function run(callback?: Callback) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000_000);
  // Seeding draws random IDs; number them so the runs can be compared.
  let next = 0;
  const uuid = vi
    .spyOn(crypto, "randomUUID")
    .mockImplementation(
      () => `00000000-0000-4000-8000-${(next++).toString().padStart(12, "0")}` as const,
    );
  const db = tab(freshFactory());
  try {
    await seedCurrentAccount(db, device, account);
    const ref = await observeCurrentDevice(db, origin, { account, key: device });
    if (ref === undefined) throw new Error("missing current device");
    const mailbox = new SharedMailbox(db);
    const results: unknown[] = [];
    const storage: unknown[] = [];
    const step = async (work: () => Promise<boolean>) => {
      results.push(await work());
      storage.push(await snapshotStorage(db));
    };
    await runTestJob(db, origin, account, job, async (writer) => {
      const project = (
        outcome: JobOutcome,
        record?: ReturnType<typeof pending>,
        accepted?: string,
      ) =>
        mailbox.project(
          account,
          device,
          outcome,
          record,
          accepted,
          new AbortController().signal,
          origin,
          writer,
          callback,
        );
      // A new ready form, then the same projection again (unchanged).
      await step(() => project(wait(1), pending(1)));
      await step(() => project(wait(1), pending(1)));
      // A submitted choice survives a new deadline for the same fence.
      const row = await mailbox.read(ids);
      if (row === undefined) throw new Error("missing projected form");
      await step(() => mailbox.submit(row, { action: "deny" }, 100));
      await step(() => project(wait(1, 2500), pending(1)));
      // An older fence is refused; a newer one replaces the form; the choice is accepted.
      await step(() => project(wait(2), pending(2)));
      await step(() => project(wait(1), pending(1)));
      await step(() => project(wait(2), pending(2), device));
      // A terminal outcome clears it.
      await step(() => project({ job_id: job, state: "completed", session_applied: false }));
    });
    return { results, storage };
  } finally {
    db.close();
    uuid.mockRestore();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

test("R1d-2: the projection callback changes no result, row or order, and reports only the rows put", async () => {
  const without = await run();
  const reported: Pick<SharedApprovalRow, "fence" | "phase">[] = [];
  const recorded = await run((row) => {
    reported.push(row);
  });
  const throwing = await run(() => {
    throw new Error("diagnostics failed");
  });
  expect(recorded).toEqual(without);
  expect(throwing).toEqual(without);
  expect(without.results).toEqual([true, false, true, true, true, false, true, true]);
  expect(reported).toEqual([
    { fence: 1, phase: "ready" },
    { fence: 1, phase: "submitted" },
    { fence: 2, phase: "ready" },
    { fence: 2, phase: "accepted" },
  ]);
});
