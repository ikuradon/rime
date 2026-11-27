// oxlint-disable eslint/max-lines-per-function -- multi-stage ledger expectations share their original decision
import { assert, expect, test } from "vite-plus/test";
import type { JobOutcome } from "@rime/api-types";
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
import type { PermissionSnapshot } from "../sync/types.ts";
import { Jobs } from "./jobs.ts";
import { matchShortPermit, mayRepublish, sharedChoice, sharedEffect } from "./shared-ledger.ts";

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
  const transport: typeof fetch = () => Promise.resolve(Response.json(outcome));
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
  const request = {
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
