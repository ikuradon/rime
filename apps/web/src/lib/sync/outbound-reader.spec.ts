import type { JobOutcome } from "@rime/api-types";
import { expect, test, vi } from "vite-plus/test";
import { ApiClient, ApiFailure } from "../api/index.ts";
import { Jobs } from "../signer/jobs.ts";
import { isDecision } from "./decision-wire.ts";
import { reconcileForCheckpoint } from "./reconcile.ts";
import { outcomeRetention } from "./shared-state.ts";
import { applyRecord, emptyState, type DecisionRecord } from "./state.ts";
import type { HistoryCandidate } from "./shared-types.ts";

const author = "aa".repeat(32);
const client = "cc".repeat(32);
const jobId = "bb".repeat(32);
const eventId = "ee".repeat(32);
const outbound = { executionFence: 5, jobDeadline: 200 };
const decision: DecisionRecord = {
  kind: "decision",
  requestId: jobId,
  jobId,
  client,
  requestHash: "dd".repeat(32),
  decision: { kind: "allow" },
  effect: { kind: "connect", permissionsV2: { signKinds: [1], crypto: [] } },
  outbound,
};
const candidate: HistoryCandidate = {
  kind: "job_history",
  jobId,
  client,
  ...outbound,
  mode: "manual",
  result: "ok",
  responseEventId: eventId,
  display: { method: "connect", appName: "C" },
};
const completed: JobOutcome = {
  job_id: jobId,
  state: "completed",
  response_fence: outbound.executionFence,
  response_event_id: eventId,
  session_applied: true,
};

function logState(ambiguous = false) {
  const state = emptyState();
  applyRecord(state, decision, 2, 100, author, 2);
  applyRecord(state, candidate, 3, 101, author, 2);
  if (ambiguous)
    applyRecord(state, { ...candidate, responseEventId: "ff".repeat(32) }, 4, 101, author, 2);
  return state;
}

function jobs(result: JobOutcome | ApiFailure) {
  const reader = new Jobs(new ApiClient("https://test.invalid", undefined, fetch, undefined, 2));
  const lookup = vi.spyOn(reader, "outcome");
  if (result instanceof ApiFailure) lookup.mockRejectedValue(result);
  else lookup.mockResolvedValue(result);
  return { reader, lookup };
}

test("the v2 outbound field describes only a provisional connect with its own job identity", () => {
  expect(isDecision(decision, 2)).toBe(true);
  expect(isDecision(decision, 1)).toBe(false);
  expect(isDecision({ ...decision, requestId: "other" }, 2)).toBe(false);
  expect(isDecision({ ...decision, consumeSecret: "ad".repeat(32) }, 2)).toBe(false);
  expect(isDecision({ ...decision, outbound: { ...outbound, executionFence: 0 } }, 2)).toBe(false);
  expect(isDecision({ ...decision, outbound: { ...outbound, jobDeadline: 0 } }, 2)).toBe(false);
});

test("rotation reconciles once and retains the original connect and history positions", async () => {
  const { reader, lookup } = jobs(completed);
  const state = await reconcileForCheckpoint(logState(), reader, 110);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(jobId);
  expect(state.pending.has(jobId)).toBe(false);
  expect(state.clients.get(client)).toMatchObject({ connected: true, connectionSeq: 2 });
  expect(state.shared?.history.get(jobId)).toMatchObject({
    originSeq: 3,
    author,
    sessionApplied: true,
  });
});

test("two eligible responses remain unresolved through rotation and never grant permission", async () => {
  const { reader, lookup } = jobs(completed);
  const state = await reconcileForCheckpoint(logState(true), reader, 110);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(jobId);
  expect(state.pending.get(jobId)).toMatchObject({ originSeq: 2, author });
  expect(state.shared?.historyCandidates.size).toBe(2);
  expect(state.shared?.unreconciled?.has(jobId)).toBe(true);
  expect(state.shared?.history.has(jobId)).toBe(false);
  expect(state.clients.has(client)).toBe(false);
  expect(() => {
    applyRecord(state, { kind: "confirm", jobId }, 5, 111, author, 2);
  }).toThrow("invalid permission log");
  const expired = await reconcileForCheckpoint(state, reader, 201 + outcomeRetention);
  expect(expired.pending.has(jobId)).toBe(false);
  expect(expired.clients.has(client)).toBe(false);
});

test.each([
  [
    "authenticated absence after retention",
    new ApiFailure("not_found", 404),
    201 + outcomeRetention,
    false,
  ],
  ["absence within retention", new ApiFailure("not_found", 404), 200 + outcomeRetention, true],
  ["transport failure after retention", new ApiFailure("network"), 201 + outcomeRetention, true],
  ["server journal unavailable", new ApiFailure("unavailable", 503), 201 + outcomeRetention, true],
])("%s", async (_name, error, now, carry) => {
  const state = await reconcileForCheckpoint(logState(), jobs(error).reader, now);
  expect(state.clients.has(client)).toBe(false);
  expect(state.pending.has(jobId)).toBe(carry);
  expect(state.shared?.unreconciled?.has(jobId)).toBe(carry);
});

test.each([
  { ...completed, response_event_id: "ff".repeat(32) },
  { ...completed, response_fence: 6 },
  { ...completed, session_applied: false },
])("a contradictory completion carries the original evidence", async (outcome) => {
  const state = await reconcileForCheckpoint(logState(), jobs(outcome).reader, 110);
  expect(state.pending.get(jobId)).toMatchObject({ originSeq: 2, author });
  expect(state.clients.has(client)).toBe(false);
  expect(state.shared?.unreconciled?.has(jobId)).toBe(true);
});

test.each(["logout", "block"] as const)(
  "later %s remains effective when folding a verified outbound confirm",
  (kind) => {
    const state = logState();
    applyRecord(
      state,
      { kind: "restrict", operationId: "ff".repeat(32), client, effect: { kind } },
      4,
      102,
      author,
      2,
    );
    applyRecord(state, { kind: "confirm", jobId }, 5, 103, author, 2);
    expect(state.clients.get(client)?.connected).toBe(false);
    expect(state.pending.has(jobId)).toBe(false);
    expect(state.shared?.history.get(jobId)?.sessionApplied).toBe(true);
  },
);
