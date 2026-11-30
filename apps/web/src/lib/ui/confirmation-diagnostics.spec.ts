import type { JobOutcome } from "@rime/api-types";
import { expect, test, vi } from "vite-plus/test";
import { ApiFailure } from "../api/error.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { WorkerDiagnostics } from "../worker/diagnostics.ts";
import type { Account } from "./account-flow.ts";
import { approvalOutcome } from "./shared-navigation.ts";

const job = "c".repeat(64);
const response: JobOutcome = { job_id: job, state: "completed", session_applied: false };
const failure = new ApiFailure("forbidden", 403);
const timedOut = new ApiFailure("network");
const cases = [
  { get: () => Promise.resolve(response), value: response, result: "completed", http: "2xx" },
  { get: () => Promise.reject(failure), value: failure, result: "failed", http: "4xx" },
  { get: () => Promise.reject(timedOut), value: timedOut, result: "timeout", http: "unknown" },
];

function mockTimeout(isTimedOut: boolean) {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  return vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms) =>
      isTimedOut && ms === 4000 ? AbortSignal.abort() : realTimeout(ms),
    );
}

test.each(cases)("records the outcome state and HTTP class (result=$result)", async (scenario) => {
  const db = tab(freshFactory());
  const diagnostics = new WorkerDiagnostics(db);
  const mocked = mockTimeout(scenario.value === timedOut);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the outcome transport is used.
  const verified = { api: { withSignal: () => ({ request: scenario.get }) } } as unknown as Account;
  try {
    const value = await approvalOutcome(verified, job, diagnostics).catch(
      (error: unknown) => error,
    );
    expect(value).toBe(scenario.value);
    await diagnostics.flush();
    const rows = await diagnostics.read();
    expect(rows).toMatchObject([
      { event: "confirmation-outcome-started", job },
      {
        event: "confirmation-outcome",
        attempt: rows[0]?.attempt,
        job,
        result: scenario.result,
        http: scenario.http,
      },
    ]);
  } finally {
    mocked.mockRestore();
    db.close();
  }
});
