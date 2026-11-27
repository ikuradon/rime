import { expect, test } from "vite-plus/test";
import { fitCheckpoint } from "./checkpoint-capacity.ts";
import { checkpointState } from "./checkpoint.ts";
import { emptySharedState } from "./shared-state.ts";
import type { ApprovalOnce, SharedState } from "./shared-types.ts";
import { emptyState } from "./state.ts";

const hex = (character: string) => character.repeat(64);
const protectedJob = hex("1");
const oldest = hex("2");
const middle = hex("3");
const newest = hex("4");
const author = hex("a");
const permit: ApprovalOnce = {
  kind: "approval_once",
  jobId: protectedJob,
  approvalFence: 1,
  pendingSeq: 1,
  pendingAuthor: author,
  choiceSeq: 2,
  choiceAuthor: author,
  client: hex("b"),
  signerKey: hex("c"),
  userKey: hex("d"),
  method: "ping",
  paramsHash: hex("e"),
  expiresAt: 600,
  clientGenerationAtClaim: 3,
};

function fixture() {
  const shared = emptySharedState();
  shared.once.set(`${protectedJob}:1`, { record: permit, originSeq: 3, author, createdAt: 310 });
  // Deliberately insert out of time order, with the permit's evidence older than every other row.
  addHistory(shared, newest, 400, 7);
  addHistory(shared, protectedJob, 320, 4);
  addHistory(shared, middle, 360, 6);
  addHistory(shared, oldest, 340, 5);
  return { ...emptyState(), shared };
}

function addHistory(shared: SharedState, jobId: string, time: number, originSeq: number): void {
  shared.history.set(jobId, {
    originSeq,
    author,
    createdAt: time,
    occurredAt: time,
    sessionApplied: false,
    record: {
      kind: "job_history",
      jobId,
      executionFence: 2,
      responseEventId: hex("f"),
      jobDeadline: 500,
      client: permit.client,
      display: { method: "ping", appName: "app" },
      mode: "manual",
      result: "ok",
    },
  });
}

test("fitCheckpoint drops the oldest optional history and keeps permit evidence", () => {
  const state = fixture();
  const expected = fixture();
  expected.shared.history.delete(oldest);
  expected.shared.history.delete(middle);
  const bytes = checkpointState(expected, [], 3);
  expect(fitCheckpoint(state, [], 3, bytes.length)).toEqual(bytes);
  expect(new Set(state.shared.history.keys())).toEqual(new Set([protectedJob, newest]));
});

test("fitCheckpoint fails when the required history and state alone exceed the budget", () => {
  const required = fixture();
  required.shared.history.delete(oldest);
  required.shared.history.delete(middle);
  required.shared.history.delete(newest);
  const budget = checkpointState(required, [], 3).length - 1;
  expect(() => fitCheckpoint(fixture(), [], 3, budget)).toThrow("invalid permission log");
});
