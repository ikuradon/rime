// oxlint-disable eslint/max-lines, eslint/max-lines-per-function -- ledger cases share authenticated approval and outcome fixtures
import { assert, expect, test, vi } from "vite-plus/test";
import type { JobOutcome, JobStep, JobStepReply } from "@rime/api-types";
import { ApiClient } from "../api/index.ts";
import { reconcileForCheckpoint } from "../sync/reconcile.ts";
import { displayHash } from "../sync/shared-wire.ts";
import type {
  ActiveSession,
  ApprovalChoice,
  ApprovalOnce,
  ApprovalPending,
  HistoryCandidate,
} from "../sync/shared-types.ts";
import {
  applyRecord,
  currentRequest,
  emptyState,
  narrowedSinceDecision,
  type State,
} from "../sync/state.ts";
import type { LogDecision, PermissionSnapshot } from "../sync/types.ts";
import { Jobs } from "./jobs.ts";
import {
  authorizeSharedEffect,
  bindSharedRequest,
  matchShortPermit,
  mayRepublish,
  sharedChoice,
  sharedEffect,
  type RetryIdentity,
} from "./shared-ledger.ts";

const jobId = "11".repeat(32);
const nextId = "12".repeat(32);
const signer = "23".repeat(32);
const client = "34".repeat(32);
const author = "45".repeat(32);
const response = "56".repeat(32);
const session: ActiveSession = {
  kind: "active",
  signerKey: signer,
  client,
  sessionGeneration: 5,
  activationId: jobId,
};
const rotated: ActiveSession = { ...session, sessionGeneration: 6, activationId: nextId };
const display = { method: "sign_event", eventKind: 1, summary: "public post", appName: "app" };
const wait: ApprovalPending = {
  kind: "approval_pending",
  jobId,
  client,
  requestId: "original",
  requestHash: "67".repeat(32),
  approvalFence: 1,
  display,
  displayHash: displayHash(display),
  expiryResponseEventId: "78".repeat(32),
  validUntilMax: 1000,
  sessionBinding: session,
};
const choice: ApprovalChoice = {
  kind: "approval_choice",
  jobId,
  client,
  requestId: wait.requestId,
  requestHash: wait.requestHash,
  approvalFence: 1,
  displayHash: wait.displayHash,
  pendingSeq: 1,
  pendingAuthor: author,
  action: "once",
  sessionBinding: session,
};
const permit: ApprovalOnce = {
  kind: "approval_once",
  jobId,
  approvalFence: 1,
  pendingSeq: 1,
  pendingAuthor: author,
  choiceSeq: 2,
  choiceAuthor: author,
  expiresAt: 400,
  client,
  signerKey: signer,
  userKey: "89".repeat(32),
  method: "sign_event",
  paramsHash: "90".repeat(32),
  clientGenerationAtClaim: 5,
  sessionBinding: session,
  authorizedSession: session,
};
const candidate: HistoryCandidate = {
  kind: "job_history",
  jobId,
  executionFence: 2,
  responseEventId: response,
  jobDeadline: 390,
  client,
  display,
  mode: "manual",
  result: "ok",
};
const complete: JobOutcome = {
  state: "completed",
  job_id: jobId,
  response_fence: 2,
  response_event_id: response,
  session_applied: false,
};
const waiting: JobOutcome = {
  state: "awaiting_approval",
  job_id: jobId,
  approval: { fence: 1, deadline: 390 },
  session_applied: false,
};
const v3 = { version: 3, session } as const;
const newSession = { version: 3, session: rotated } as const;
const retryIdentity: RetryIdentity = {
  jobId: nextId,
  client,
  requestId: "new",
  signerKey: signer,
  userKey: permit.userKey,
  method: permit.method,
  paramsHash: permit.paramsHash,
  sessionKnown: true,
  connectSecret: false,
  clientGeneration: 5,
  context: v3,
};

function setup(): State {
  const state = emptyState();
  applyRecord(state, wait, 1, 90, author, 3);
  applyRecord(state, choice, 2, 100, author, 3);
  applyRecord(state, permit, 3, 101, author, 3);
  return state;
}

function snapshot(state: State, members = [author]): PermissionSnapshot {
  return {
    head: { seq: 12, hash: response },
    anchor: new Uint8Array(),
    clients: new Map(),
    pending: state.pending,
    secrets: state.secrets,
    ...(state.shared === undefined ? {} : { shared: state.shared }),
    memberVersion: 2,
    members,
    lastNarrowing: (key) => state.clients.get(key)?.narrowingSeq ?? 0,
    currentRequest(clientKey, requestId) {
      const current = currentRequest(state, { client: clientKey, requestId });
      return current === undefined
        ? undefined
        : { ...current, narrowed: narrowedSinceDecision(state, current) };
    },
  };
}

function jobs(outcome: JobOutcome) {
  return jobsUsing(() => Promise.resolve(Response.json(outcome)));
}

function jobsUsing(transport: typeof fetch) {
  return new Jobs(
    new ApiClient(
      "https://rime.example",
      { publicKey: author, signRequest: () => "test" },
      transport,
      "https://rime.example",
      2,
    ),
  );
}

const lease = { lease_id: "ab".repeat(32), fence: 7 };

function step(expected: JobStep, reply: JobStepReply, id: string) {
  const request = vi.fn<typeof fetch>((input, init) => {
    expect(input).toBe(`https://rime.example/v1/jobs/${id}/steps`);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("x-rime-protocol")).toBe("2");
    const body = init?.body;
    assert(body instanceof Uint8Array);
    expect(JSON.parse(new TextDecoder().decode(body))).toEqual(expected);
    return Promise.resolve(Response.json(reply));
  });
  return { request, jobs: jobsUsing(request) };
}

test("bindSharedRequest sends the lease and tags and returns the selected owner and replay", async () => {
  const tags = { request_key: client, request_digest: response };
  const mock = step(
    { step: "bind_request", lease, ...tags },
    { step: "request_bound", owner_job_id: jobId, replay_event_id: response },
    nextId,
  );
  await expect(bindSharedRequest(mock.jobs, nextId, lease, tags)).resolves.toEqual({
    ownerJobId: jobId,
    replayEventId: response,
  });
  expect(mock.request).toHaveBeenCalledOnce();
});

test("authorizeSharedEffect sends the verified head, member version and exclusive deadline", async () => {
  const state = setup();
  applyRecord(state, candidate, 4, 150, author, 3);
  const matched = await matchShortPermit(snapshot(state), jobs(complete), retryIdentity, 399);
  assert(matched.kind === "allow");
  const retry = {
    kind: "decision",
    client,
    jobId: nextId,
    requestId: retryIdentity.requestId,
    requestHash: response,
    decision: { kind: "allow" },
    sessionBinding: session,
    onceSource: matched.source,
  } as const;
  applyRecord(state, retry, 5, 399, author, 3);
  const verified = snapshot(state);
  const mock = step(
    { step: "authorize", lease, sync_head: verified.head, member_version: 2, valid_before: 400 },
    { step: "authorized" },
    nextId,
  );
  vi.spyOn(mock.jobs.api, "now").mockReturnValue(399);
  await expect(authorizeSharedEffect(mock.jobs, retry, lease, verified, v3)).resolves.toEqual({
    kind: "allow",
    validBefore: 400,
  });
  expect(mock.request).toHaveBeenCalledOnce();
});

test("shared choice is bound to the wait, display, member and original L17 position", () => {
  const state = setup();
  const chosen = sharedChoice(snapshot(state), wait, waiting, wait.displayHash, v3, 110);
  expect(chosen).toMatchObject({
    kind: "ready",
    action: "once",
    source: { pendingSeq: 1, choiceSeq: 2 },
  });
  expect(sharedChoice(snapshot(state), wait, waiting, wait.displayHash, newSession, 110)).toEqual({
    kind: "reconfirm",
  });
  expect(sharedChoice(snapshot(state), wait, waiting, response, v3, 110)).toEqual({
    kind: "reconfirm",
  });
  expect(sharedChoice(snapshot(state, [client]), wait, waiting, wait.displayHash, v3, 110)).toEqual(
    { kind: "reconfirm" },
  );
  expect(sharedChoice(snapshot(state), wait, waiting, wait.displayHash, v3, 390)).toEqual({
    kind: "waiting",
  });
  const newFence = { ...waiting, approval: { fence: 2, deadline: 390 } };
  expect(sharedChoice(snapshot(state), wait, newFence, wait.displayHash, v3, 110)).toEqual({
    kind: "reconfirm",
  });
  applyRecord(
    state,
    { kind: "restrict", client, operationId: nextId, effect: { kind: "revoke" } },
    4,
    120,
    author,
    3,
  );
  expect(sharedChoice(snapshot(state), wait, waiting, wait.displayHash, v3, 130)).toEqual({
    kind: "reconfirm",
  });
});

test("same operation with a new ID uses the original exclusive expiry and established session", async () => {
  const state = setup();
  applyRecord(state, candidate, 4, 150, author, 3);
  const request = retryIdentity;
  await expect(matchShortPermit(snapshot(state), jobs(waiting), request, 200)).resolves.toEqual({
    kind: "wait",
  });
  await expect(
    matchShortPermit(snapshot(state), jobs(complete), { ...request, context: newSession }, 200),
  ).resolves.toEqual({ kind: "ordinary" });
  await expect(matchShortPermit(snapshot(state), jobs(complete), request, 400)).resolves.toEqual({
    kind: "ordinary",
  });
  const matched = await matchShortPermit(snapshot(state), jobs(complete), request, 399);
  assert(matched.kind === "allow");
  const retry = {
    kind: "decision",
    jobId: nextId,
    client,
    requestId: "new",
    requestHash: response,
    decision: { kind: "allow" },
    sessionBinding: session,
    onceSource: matched.source,
  } as const;
  applyRecord(state, retry, 5, 399, author, 3);
  expect(sharedEffect(snapshot(state), retry, v3, 399)).toEqual({
    kind: "allow",
    validBefore: 400,
  });
  expect(sharedEffect(snapshot(state), retry, v3, 400)).toEqual({
    kind: "deny",
    reason: "approval_expired",
  });
  expect(sharedEffect(snapshot(state), retry, newSession, 399)).toEqual({
    kind: "deny",
    reason: "permission_changed",
  });
  const later = { ...complete, job_id: nextId };
  expect(mayRepublish(later, response, snapshot(state), retry, newSession)).toBe(false);
  expect(mayRepublish(later, response, snapshot(state), retry, v3)).toBe(true);
});

test.each([
  ["paramsHash", response],
  ["method", "ping"],
  ["client", response],
  ["signerKey", response],
  ["userKey", response],
  ["requestId", wait.requestId],
  ["jobId", wait.jobId],
] satisfies [keyof RetryIdentity, string][])(
  "a different retry %s cannot borrow approval",
  async (field, value) => {
    const state = setup();
    applyRecord(state, candidate, 4, 150, author, 3);
    await expect(
      matchShortPermit(snapshot(state), jobs(complete), { ...retryIdentity, [field]: value }, 200),
    ).resolves.toEqual({ kind: "ordinary" });
  },
);

test.each([
  { label: "error", record: { ...candidate, result: "error" } },
  { label: "denied", record: { ...candidate, result: "denied" } },
  { label: "approval_pending", record: wait },
] as const)("a $label history cannot authorize a new request", async ({ record }) => {
  const state = setup();
  assert(state.shared !== undefined);
  state.shared.history.set(jobId, {
    record,
    author,
    originSeq: 4,
    createdAt: 150,
    occurredAt: 150,
    sessionApplied: false,
  });
  await expect(
    matchShortPermit(snapshot(state), jobs(complete), retryIdentity, 200),
  ).resolves.toEqual({ kind: "ordinary" });
});

function connectSetup(consumeSecret: boolean): State {
  const state = emptyState();
  const sessionBinding = { kind: "begin", signerKey: signer, client, baseGeneration: 4 } as const;
  const connectDisplay = { method: "connect", appName: "app" };
  const digest = displayHash(connectDisplay);
  applyRecord(
    state,
    { ...wait, sessionBinding, display: connectDisplay, displayHash: digest },
    1,
    90,
    author,
    3,
  );
  applyRecord(state, { ...choice, sessionBinding, displayHash: digest }, 2, 100, author, 3);
  applyRecord(
    state,
    { ...permit, sessionBinding, method: "connect", clientGenerationAtClaim: 4 },
    3,
    101,
    author,
    3,
  );
  const secret = "da".repeat(32);
  applyRecord(state, { kind: "issue_secret", secret }, 4, 110, author, 3);
  applyRecord(
    state,
    {
      kind: "decision",
      jobId,
      client,
      requestId: wait.requestId,
      requestHash: wait.requestHash,
      sessionBinding,
      decision: { kind: "allow" },
      effect: { kind: "connect", permissionsV2: { signKinds: [], crypto: [] } },
      ...(consumeSecret ? { consumeSecret: secret } : {}),
    },
    5,
    120,
    author,
    3,
  );
  applyRecord(state, { ...candidate, display: connectDisplay }, 6, 150, author, 3);
  return state;
}

test.each([
  {
    label: "confirmed session and consumed secret",
    sessionApplied: true,
    consumed: true,
    result: "allow",
  },
  { label: "session unapplied", sessionApplied: false, consumed: true, result: "ordinary" },
  { label: "secret unconsumed", sessionApplied: true, consumed: false, result: "ordinary" },
])("connect retry checks $label", async ({ sessionApplied, consumed, result }) => {
  await expect(
    matchShortPermit(
      snapshot(connectSetup(consumed)),
      jobs({ ...complete, session_applied: sessionApplied }),
      { ...retryIdentity, method: "connect", connectSecret: true },
      200,
    ),
  ).resolves.toMatchObject({ kind: result });
});

type Decision = Extract<LogDecision, { kind: "decision" }>;

test.each([
  { label: "the same decision twice", changed: {}, previous: 1 },
  { label: "a different request ID", changed: { requestId: "new" }, previous: 0 },
  { label: "a different job ID", changed: { jobId: nextId }, previous: 0 },
])("a shared choice cannot authorize $label", ({ changed, previous }) => {
  const state = setup();
  const result = sharedChoice(snapshot(state), wait, waiting, wait.displayHash, v3, 110);
  assert(result.kind === "ready");
  const original: Decision = {
    kind: "decision",
    jobId,
    client,
    requestId: wait.requestId,
    requestHash: wait.requestHash,
    approvalSource: result.source,
    sessionBinding: session,
    decision: { kind: "allow" },
  };
  for (let index = 0; index < previous; index += 1) applyRecord(state, original, 4, 110, author, 3);
  expect(() => {
    applyRecord(state, { ...original, ...changed }, 5, 111, author, 3);
  }).toThrow("invalid permission log");
  expect(state.requests.size).toBe(previous);
});

test("rotation distinguishes the selected outcome and preserves L17 over a late grant", async () => {
  const state = setup();
  applyRecord(
    state,
    {
      kind: "decision",
      jobId,
      client,
      requestId: wait.requestId,
      requestHash: wait.requestHash,
      sessionBinding: session,
      decision: { kind: "allow" },
      effect: { kind: "grant", permissionsV2: { signKinds: [1], crypto: [] } },
    },
    4,
    104,
    author,
    3,
  );
  applyRecord(state, { ...candidate, responseEventId: "aa".repeat(32) }, 5, 145, author, 3);
  applyRecord(state, candidate, 6, 150, author, 3);
  const reconciled = await reconcileForCheckpoint(state, jobs(complete), 200);
  expect(reconciled.shared?.history.get(jobId)).toMatchObject({
    record: candidate,
    originSeq: 6,
    occurredAt: 150,
  });
  expect(reconciled.clients.get(client)).toMatchObject({
    permissionSeq: 4,
    permissionsV2: { signKinds: [1] },
  });
  applyRecord(
    state,
    { kind: "restrict", client, operationId: nextId, effect: { kind: "revoke" } },
    7,
    160,
    author,
    3,
  );
  const revoked = await reconcileForCheckpoint(state, jobs(complete), 200);
  expect(revoked.clients.get(client)).toMatchObject({
    permissionSeq: 7,
    narrowingSeq: 7,
    permissions: { kinds: [] },
  });
  expect(revoked.pending.has(jobId)).toBe(false);
});
