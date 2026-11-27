import { expect, test } from "vite-plus/test";
import { checkpointState, readCheckpoint } from "./checkpoint.ts";
import {
  applyRecord,
  carriedRequests,
  currentRequest,
  emptyState,
  narrowedSinceDecision,
} from "./state.ts";
import type { LogDecision } from "./types.ts";
import { must } from "../storage/test-support.ts";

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

test("an original decision still sees a later restriction across a grant and checkpoint", () => {
  const state = emptyState();
  const draft: Extract<LogDecision, { kind: "decision" }> = {
    kind: "decision",
    decision: { kind: "allow" },
    client: "11".repeat(32),
    jobId: "22".repeat(32),
    requestHash: "33".repeat(32),
    requestId: "original",
  };
  applyRecord(state, draft, 1, 1000);
  expect(narrowedSinceDecision(state, must(currentRequest(state, draft)))).toBe(false);
  applyRecord(
    state,
    {
      kind: "restrict",
      effect: { kind: "logout" },
      client: draft.client,
      operationId: "44".repeat(32),
    },
    2,
    1000,
  );
  const grant = {
    ...draft,
    jobId: "55".repeat(32),
    requestId: "new",
    effect: { kind: "connect" as const, permissions: { methods: ["ping" as const], kinds: [] } },
  };
  applyRecord(state, grant, 3, 1000);
  applyRecord(state, { kind: "confirm", jobId: grant.jobId }, 4, 1000);

  const restored = readCheckpoint(
    {
      state: checkpointState(state, carriedRequests(state, 1000)),
      provisionalCount: 0,
      provisionalAt: () => {},
    },
    { seq: 4, hash: "11".repeat(32) },
  );
  expect(restored.clients.get(draft.client)?.connected).toBe(true);
  expect(narrowedSinceDecision(restored, must(currentRequest(restored, draft)))).toBe(true);
  expect(narrowedSinceDecision(restored, must(currentRequest(restored, grant)))).toBe(false);
});
