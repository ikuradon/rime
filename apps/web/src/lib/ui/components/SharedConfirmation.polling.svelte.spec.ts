import type { JobOutcome } from "@rime/api-types";
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { STORES } from "../../storage/schema.ts";
import { diagnosticsDatabase, freshFactory, hex, rawPut, tab } from "../../storage/test-support.ts";
import { WorkerDiagnostics } from "../../worker/diagnostics.ts";
import { SharedMailbox, type SharedApprovalRow } from "../../worker/shared-mailbox.ts";
import type { Account } from "../account-flow.ts";

vi.mock("$app/paths", () => ({ resolve: (url: string) => url }));

const accountId = hex(1);
const device = hex(2);
const job = hex(3);
const deadline = 2000;
const sensitiveUrl = "https://private.example/?token=private-token#approve&secret";
const start = 1_790_000_000_000;
const swEvents = ["resume", "choice-accepted", "pending-cleared"] as const;

const outcome: JobOutcome = {
  job_id: job,
  state: "awaiting_approval",
  approval: { fence: 1, deadline },
  session_applied: false,
};
const row: SharedApprovalRow = {
  account: accountId,
  device,
  job,
  fence: 1,
  deadline,
  expiresAt: deadline,
  client: hex(4),
  digest: hex(5),
  display: { method: "connect", appName: sensitiveUrl },
  phase: "accepted",
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// oxlint-disable-next-line eslint/max-lines-per-function -- Exercise the real refresh timer and diagnostics across all samples.
test("ten minutes of visible polling retain the SW rows and the initial stage changes", async () => {
  const db = tab(freshFactory());
  const diagnostics = new WorkerDiagnostics(db);
  const request = vi.fn<() => Promise<JobOutcome>>(() => Promise.resolve(outcome));
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(SharedMailbox.prototype, "read").mockResolvedValue(row);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal account for the real outcome lookup.
  const account = {
    accountId,
    key: { publicKey: device },
    rt: { db },
    api: { now: () => 1000, withSignal: () => ({ protocol: 2, request }) },
  } as unknown as Account;

  const { default: SharedConfirmation } = await import("./SharedConfirmation.svelte");
  await rawPut(
    diagnosticsDatabase(db),
    STORES.workerDiagnostics,
    "events",
    swEvents.map((event) => ({
      at: start - 1,
      job,
      event,
      attempt: crypto.randomUUID(),
    })),
  );
  vi.useFakeTimers({
    now: start,
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  const view = render(SharedConfirmation, { account, job });
  try {
    // B1 (t443): the page probes the main database once when it opens (decision-guard). Wait for that probe's row
    // before any fake time passes, so the probe always commits before its 2 s bound and leaves exactly one row.
    await vi.waitFor(
      async () => {
        const rows = await diagnostics.read();
        expect(rows.filter(({ event }) => event === "main-db-probe")).toEqual([
          expect.objectContaining({ result: "ok" }),
        ]);
      },
      { interval: 1 },
    );
    const sampleReady = (sample: number) =>
      vi.waitFor(
        async () => {
          const rows = await diagnostics.read();
          expect(
            rows.find(({ event }) => event === "confirmation-mailbox")?.count,
          ).toBeGreaterThanOrEqual(sample);
        },
        { interval: 1 },
      );
    for (let sample = 1; sample <= 120; sample++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Advance only after this poll has committed to the ring.
      await sampleReady(sample);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Drive the component's next scheduled refresh.
      await vi.advanceTimersByTimeAsync(5000);
    }
    await sampleReady(121);
    expect(request).toHaveBeenCalledTimes(121);
    expect(screen.getByRole("status").textContent).toBe("判断を受け付けました。");
    const rows = await diagnostics.read();
    expect(rows.slice(0, 3).map(({ event }) => event)).toEqual(swEvents);
    expect(
      rows.filter(({ event }) => event === "confirmation-stage").map(({ result }) => result),
    ).toEqual(["checking", "accepted"]);
    const completed = rows.filter(({ event }) =>
      ["confirmation-outcome", "confirmation-mailbox"].includes(event),
    );
    expect(rows.filter(({ event }) => event === "main-db-probe")).toEqual([
      expect.objectContaining({ op: "main-db-probe", result: "ok" }),
    ]);
    expect(rows).toHaveLength(8);
    expect(completed.map(({ count }) => count)).toEqual([121, 121]);
    for (const { at, lastAt } of completed) expect(lastAt).toBeGreaterThanOrEqual(at + 600_000);
    expect(JSON.stringify(rows)).not.toContain(sensitiveUrl);
    expect(JSON.stringify(rows)).not.toContain("private-token");
  } finally {
    view.unmount();
    db.close();
  }
});
