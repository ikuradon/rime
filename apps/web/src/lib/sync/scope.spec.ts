// oxlint-disable eslint/max-lines, eslint/max-lines-per-function, import/max-dependencies -- exercise complete record and checkpoint transitions
import { assert, expect, test } from "vite-plus/test";
import {
  displayFor,
  scopedApproval,
  sharedProposal,
  validSelection,
} from "../signer/shared-proposal.ts";
import { hex } from "../storage/test-support.ts";
import { readPolicyCheckpoint, writePolicyCheckpoint } from "./policy-checkpoint.ts";
import { emptyPolicyState, sessionKey } from "./policy-record.ts";
import { appDataKey, assertScopeReservations, scopeKey } from "./scope.ts";
import { emptySharedState } from "./shared-state.ts";
import type {
  ActiveSession,
  ApprovalPending,
  ApprovalSource,
  PolicyScope,
} from "./shared-types.ts";
import { displayHash, isDisplay } from "./shared-wire.ts";
import { applyRecord, emptyState, type DecisionRecord, type State } from "./state.ts";
import type { PermissionSnapshot } from "./types.ts";
import { encodeLogRecord, readVersionedLogRecord } from "./wire.ts";

const a = hex(1);
const b = hex(2);
const first = hex(3);
const competing = hex(4);
const device = hex(5);
const secondDevice = hex(6);
const eventId = hex(7);
const requestHash = hex(8);
const activationId = hex(9);
const scope = { appData: { userKey: a, d: "é" } } as const;

function binding(client: string): ActiveSession {
  return { kind: "active", signerKey: b, client, sessionGeneration: 1, activationId };
}

function fixture() {
  const state = emptyState();
  const policy = emptyPolicyState();
  for (const client of [first, competing])
    policy.active.set(sessionKey(b, client), binding(client));
  state.shared = { ...emptySharedState(), policy };
  const snapshot: PermissionSnapshot = {
    head: { seq: 0, hash: activationId },
    anchor: new Uint8Array(),
    clients: new Map(
      [first, competing].map((client) => [
        client,
        { connected: true, blocked: false, permissions: { methods: [], kinds: [] } },
      ]),
    ),
    secrets: new Set(),
    pending: state.pending,
    shared: state.shared,
    currentRequest() {},
  };
  return { state, policy, snapshot };
}

function appDataRequest(mode: "once" | "always", conflict = false) {
  const request = {
    id: "d-data",
    method: "sign_event",
    event: {
      kind: 30078,
      pubkey: a,
      created_at: 100,
      tags: [["d", scope.appData.d]],
      content: "encrypted",
    },
  } as const;
  const copy = { ...request, event: { ...request.event, tags: [["d", scope.appData.d]] } };
  const display = displayFor(
    first,
    a,
    copy,
    eventId,
    {
      type: "appData",
      d: scope.appData.d,
      ...(conflict ? { conflict: true } : {}),
    },
    mode === "always" ? { scope } : {},
  );
  return { request: copy, display };
}

function selected(
  state: State,
  input: {
    seq: number;
    client: string;
    jobId: string;
    author: string;
    action: "once" | "always";
    conflict?: boolean;
  },
) {
  const { seq, client, jobId, author, action } = input;
  const { display } = appDataRequest(action, input.conflict);
  const ids = { jobId, client, requestId: jobId, requestHash };
  const wait = {
    approvalFence: 1,
    displayHash: displayHash(display),
    sessionBinding: binding(client),
  };
  const record = {
    ...ids,
    ...wait,
    kind: "approval_pending",
    display,
    expiryResponseEventId: hex(11),
    validUntilMax: 400,
  } satisfies ApprovalPending;
  applyRecord(state, record, seq, 100, author, 3);
  applyRecord(
    state,
    {
      ...ids,
      ...wait,
      kind: "approval_choice",
      pendingSeq: seq,
      pendingAuthor: author,
      action,
      ...(action === "always" ? { scope } : {}),
    },
    seq + 1,
    100,
    author,
    3,
  );
  const approvalSource: ApprovalSource = {
    jobId,
    approvalFence: 1,
    pendingSeq: seq,
    pendingAuthor: author,
    choiceSeq: seq + 1,
    choiceAuthor: author,
    sessionBinding: binding(client),
  };
  return {
    ...ids,
    kind: "decision",
    decision: { kind: "allow" },
    approvalSource,
    sessionBinding: binding(client),
  } as const;
}

test("first d reservation conflicts across two heads and two apps, cancellation permits the other app", () => {
  const { state, policy, snapshot } = fixture();
  const firstJob = selected(state, {
    client: first,
    seq: 1,
    jobId: hex(21),
    author: device,
    action: "once",
  });
  const secondJob = selected(state, {
    client: competing,
    seq: 3,
    jobId: hex(22),
    author: secondDevice,
    action: "always",
  });
  const firstPlan = scopedApproval(snapshot, firstJob, scope, eventId, "once");
  const secondPlan = scopedApproval(snapshot, secondJob, scope, eventId, "always");
  assert(firstPlan?.appDataBinding !== undefined);
  assert(secondPlan !== undefined);
  const firstRecord: DecisionRecord = { ...firstJob, ...firstPlan };
  const secondRecord: DecisionRecord = { ...secondJob, ...secondPlan };
  expect(() => encodeLogRecord(firstRecord, 2)).toThrow("invalid permission log");
  expect(readVersionedLogRecord(encodeLogRecord(firstRecord, 3)).record).toEqual(firstRecord);
  expect(() => {
    applyRecord(
      structuredClone(state),
      {
        ...firstRecord,
        appDataBinding: { ...scope.appData, eventId: hex(23) },
      },
      5,
      100,
      device,
      3,
    );
  }).toThrow("invalid permission log");
  applyRecord(state, firstRecord, 5, 100, device, 3);
  expect(scopedApproval(snapshot, secondJob, scope, eventId, "always")).toBeUndefined();
  expect(() => {
    applyRecord(structuredClone(state), secondRecord, 6, 100, secondDevice, 3);
  }).toThrow("invalid permission log");
  const restored = readPolicyCheckpoint(writePolicyCheckpoint(policy), 5);
  assertScopeReservations(restored, state.pending);
  expect(restored.appData.get(appDataKey(scope.appData))).toMatchObject({
    pendingJob: firstJob.jobId,
    eventId,
  });
  applyRecord(state, { kind: "cancel", jobId: firstJob.jobId }, 6, 100, device, 3);
  applyRecord(state, secondRecord, 7, 100, secondDevice, 3);
  applyRecord(state, { kind: "confirm", jobId: secondJob.jobId }, 8, 100, secondDevice, 3);
  expect(policy.appData.get(appDataKey(scope.appData))).toEqual({
    ...scope.appData,
    client: competing,
    eventId,
  });
  expect(policy.scopes.get(competing)?.get(scopeKey(scope))).toEqual(scope);
});

test("a conflicting single signature, scope revocation and logout preserve the original d owner", () => {
  const { state, policy, snapshot } = fixture();
  const firstJob = selected(state, {
    client: first,
    seq: 1,
    jobId: hex(31),
    author: device,
    action: "always",
  });
  const plan = scopedApproval(snapshot, firstJob, scope, eventId, "always");
  assert(plan !== undefined);
  applyRecord(state, { ...firstJob, ...plan }, 3, 100, device, 3);
  applyRecord(state, { kind: "confirm", jobId: firstJob.jobId }, 4, 100, device, 3);
  const { request } = appDataRequest("once");
  const context = { now: 100, userKey: a, relays: [], policy };
  expect(sharedProposal(snapshot, first, b, request, context).kind).toBe("allow");
  const opponent = selected(state, {
    client: competing,
    seq: 5,
    jobId: hex(32),
    author: secondDevice,
    action: "once",
    conflict: true,
  });
  expect(sharedProposal(snapshot, competing, b, request, context)).toMatchObject({
    kind: "ask",
    detail: { conflict: true },
  });
  expect(scopedApproval(snapshot, opponent, scope, eventId, "once")).toBeUndefined();
  applyRecord(state, opponent, 7, 100, secondDevice, 3);
  expect(state.pending.has(opponent.jobId)).toBe(false);
  expect(policy.appData.get(appDataKey(scope.appData))?.client).toBe(first);
  const revoke = {
    kind: "restrict",
    client: first,
    operationId: hex(33),
    effect: { kind: "revoke_scope", scope },
  } as const;
  expect(() => encodeLogRecord(revoke, 2)).toThrow("invalid permission log");
  expect(readVersionedLogRecord(encodeLogRecord(revoke, 3)).record).toEqual(revoke);
  applyRecord(state, revoke, 8, 100, device, 3);
  expect(sharedProposal(snapshot, first, b, request, context).kind).toBe("ask");
  applyRecord(
    state,
    {
      kind: "restrict",
      client: first,
      operationId: hex(34),
      effect: {
        kind: "logout",
        target: { kind: "legacy_row", signerKey: b, sessionGeneration: 1 },
      },
    },
    9,
    100,
    device,
    3,
  );
  expect(policy.scopes.has(first)).toBe(false);
  const reconnect = hex(35);
  applyRecord(
    state,
    {
      kind: "approve_session",
      client: first,
      signerKey: b,
      operationId: reconnect,
      expectedGeneration: 1,
      effect: { kind: "reauthorize", permissionsV2: { signKinds: [], crypto: [] } },
    },
    10,
    100,
    device,
    3,
  );
  applyRecord(
    state,
    {
      kind: "confirm_session",
      operationId: reconnect,
      sessionGeneration: 2,
      activationId: reconnect,
    },
    11,
    100,
    device,
    3,
  );
  expect(sharedProposal(snapshot, first, b, request, context).kind).toBe("ask");
  expect(policy.appData.get(appDataKey(scope.appData))?.client).toBe(first);
});

test("v3 scope display is typed and requires exact scope with no burst override", () => {
  const { display } = appDataRequest("always");
  expect(isDisplay(display, 3)).toBe(true);
  expect(isDisplay(display, 2)).toBe(false);
  expect(isDisplay({ ...display, scope: { zap: true } }, 3)).toBe(false);
  expect(validSelection(display, { action: "always", scope })).toBe(true);
  expect(validSelection(display, { action: "always", scope: { zap: true } })).toBe(false);
  expect(validSelection({ ...display, burst: true }, { action: "always", scope })).toBe(false);
});

function reservation(index: number, now: number): DecisionRecord {
  return {
    kind: "decision",
    client: first,
    requestId: String(index),
    requestHash,
    jobId: hex(40 + index),
    decision: { kind: "allow" },
    sessionBinding: binding(first),
    autoSign: { kind: 24242, reservedAt: now },
  };
}

test("v3 head re-evaluation counts 10 signed reservations through rotation and rejects rollback", () => {
  const { state, policy, snapshot } = fixture();
  const blossom = {
    id: "blossom",
    method: "sign_event",
    event: {
      kind: 24242,
      pubkey: a,
      created_at: 100,
      content: "",
      tags: [
        ["t", "get"],
        ["expiration", "400"],
      ],
    },
  } as const;
  const request = {
    ...blossom,
    event: {
      ...blossom.event,
      tags: [
        ["t", "get"],
        ["expiration", "400"],
      ],
    },
  };
  function evaluate(now: number, from = policy) {
    return sharedProposal(snapshot, first, b, request, {
      policy: from,
      userKey: a,
      relays: [],
      now,
    });
  }
  expect(evaluate(100)).toMatchObject({
    kind: "allow",
    autoSign: { kind: 24242, reservedAt: 100 },
  });
  for (let index = 0; index < 10; index += 1)
    applyRecord(
      state,
      reservation(index, 100),
      index + 1,
      100,
      // oxlint-disable-next-line vitest/no-conditional-in-test -- model reservations from two independent devices
      index % 2 === 0 ? device : secondDevice,
      3,
    );
  expect(() => {
    applyRecord(structuredClone(state), reservation(10, 100), 11, 100, secondDevice, 3);
  }).toThrow("invalid permission log");
  expect(() => encodeLogRecord(reservation(10, 100), 2)).toThrow("invalid permission log");
  const rotated = readPolicyCheckpoint(writePolicyCheckpoint(policy), 10);
  expect(evaluate(159, rotated)).toMatchObject({ kind: "ask", burst: true });
  expect(evaluate(160, rotated)).toMatchObject({ kind: "allow" });
  expect(evaluate(99, rotated).kind).toBe("ask");
  expect(rotated.autoSign.size).toBe(10);
  expect(() => {
    applyRecord(structuredClone(state), reservation(1, 160), 11, 160, secondDevice, 3);
  }).toThrow("invalid permission log");
});

test("scope checkpoints cap the number of distinct grants", () => {
  const { policy, snapshot } = fixture();
  const entries = new Map<string, PolicyScope>();
  for (let i = 0; i < 64; i += 1) {
    const relay = { relayUrl: `wss://r${i}.example` };
    entries.set(scopeKey(relay), relay);
  }
  policy.scopes.set(first, entries);
  expect(
    scopedApproval(snapshot, { client: first, jobId: eventId }, { zap: true }, eventId, "always"),
  ).toBeUndefined();
  expect(
    scopedApproval(snapshot, { client: first, jobId: eventId }, { zap: true }, eventId, "once"),
  ).toEqual({});
});
