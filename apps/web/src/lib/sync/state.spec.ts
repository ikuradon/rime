import { expect, test } from "vite-plus/test";
import { applyRecord, carriedRequests, emptyState } from "./state.ts";
import type { LogDecision } from "./types.ts";

test("carries a request exactly 24 hours old and drops one second older", () => {
  const state = emptyState();
  const base: Extract<LogDecision, { kind: "decision" }> = {
    kind: "decision",
    decision: { kind: "allow" },
    client: "11".repeat(32),
    jobId: "22".repeat(32),
    requestHash: "33".repeat(32),
    requestId: "boundary",
  };
  const now = 100000;
  applyRecord(state, { ...base, requestId: "expired", jobId: "44".repeat(32) }, 1, now - 86401);
  applyRecord(state, base, 2, now - 86400);

  expect(carriedRequests(state, now).map((request) => request.original.requestId)).toEqual([
    "boundary",
  ]);
});
