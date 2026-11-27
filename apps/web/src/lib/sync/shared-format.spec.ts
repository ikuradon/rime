// oxlint-disable eslint/max-lines-per-function -- the versioned migration fixture shares one state
import { assert, expect, test } from "vite-plus/test";
import { sessionFor } from "../signer/shared-ledger.ts";
import { checkpointState, readCheckpoint } from "./checkpoint.ts";
import { sessionKey } from "./policy-record.ts";
import { displayHash } from "./shared-wire.ts";
import { applyRecord, emptyState } from "./state.ts";
import type { LogDecision, PermissionSnapshot } from "./types.ts";
import {
  encode,
  encodeLogRecord,
  isLogRecord,
  readLogRecord,
  readVersionedLogRecord,
  updateRequired,
} from "./wire.ts";

const b = "ab".repeat(32);
const newB = "bc".repeat(32);
const c = "cd".repeat(32);
const author = "de".repeat(32);
const op = "11".repeat(32);
const logoutId = "22".repeat(32);
const permissionsV2 = { signKinds: [1], crypto: [] };
const approval: Extract<LogDecision, { kind: "approve_session" }> = {
  kind: "approve_session",
  signerKey: b,
  client: c,
  operationId: op,
  expectedGeneration: 4,
  effect: { kind: "reauthorize", permissionsV2 },
};

const emptyCheckpoint = { clients: [], requests: [], secrets: [] };
test.each([
  { version: 1, plaintext: encode({ version: 1, ...emptyCheckpoint }) },
  { version: 2, plaintext: encode({ version: 2, ...emptyCheckpoint }) },
  { version: 3, plaintext: checkpointState(emptyState(), [], 3) },
])("reads checkpoint format $version", ({ plaintext }) => {
  const state = plaintext.slice();
  const snapshot = readCheckpoint(
    { state, provisionalCount: 0, provisionalAt() {} },
    { seq: 0, hash: "00".repeat(32) },
  );
  expect(snapshot.clients.size).toBe(0);
  expect(snapshot.pending.size).toBe(0);
});

test("reads unversioned v1 and v2, rejects unknown kinds and duplicate JSON keys", () => {
  const v1 = { kind: "restrict", client: c, operationId: op, effect: { kind: "logout" } } as const;
  expect(readLogRecord(encode(v1))).toEqual(v1);
  expect(readLogRecord(encodeLogRecord(v1, 2))).toEqual(v1);
  expect(() => readLogRecord(encode({ v: 3, kind: "future_type" }))).toThrow(updateRequired);
  const duplicate = new TextEncoder().encode(
    '{"kind":"issue_secret","kind":"security_cursor","v":3,"throughCursor":2}',
  );
  expect(() => readLogRecord(duplicate)).toThrow("invalid permission log");
  expect(() =>
    readLogRecord(
      encode({
        ...v1,
        v: 1,
        effect: {
          kind: "logout",
          target: { kind: "legacy_row", signerKey: b, sessionGeneration: 1 },
        },
      }),
    ),
  ).toThrow("invalid permission log");
});

test("v3 settings approval requires B and compares it with the supplied verified key", () => {
  expect(readVersionedLogRecord(encodeLogRecord(approval, 3), b)).toEqual({
    record: approval,
    version: 3,
  });
  expect(() => readVersionedLogRecord(encodeLogRecord(approval, 3), newB)).toThrow(
    "invalid permission log",
  );
  const { signerKey: _, ...legacy } = approval;
  expect(() => readLogRecord(encode({ ...legacy, v: 3 }))).toThrow("invalid permission log");
  expect(() => readLogRecord(encode({ ...approval, signerKey: "invalid", v: 3 }))).toThrow(
    "invalid permission log",
  );
  expect(readLogRecord(encodeLogRecord(legacy, 2))).toEqual(legacy);
});

test("v4 provisional settings approval checks verified B while a kit uses the encrypted value", () => {
  const base = { seq: 1, hash: "12".repeat(32) };
  function checkpoint() {
    return {
      state: checkpointState(emptyState(), [], 4),
      provisionalCount: 1,
      provisionalAt: () => ({
        originSeq: 1n,
        jobId: op,
        content: encodeLogRecord(approval, 3),
        free() {},
      }),
    };
  }
  expect(readCheckpoint(checkpoint(), base, b).pending.get(op)?.record).toEqual(approval);
  expect(() => readCheckpoint(checkpoint(), base, newB)).toThrow("invalid permission log");
  expect(readCheckpoint(checkpoint(), base).pending.get(op)?.record).toEqual(approval);
});

test.each([
  { label: "zero-width format characters", requestId: "\uFEFFprefix\u200B", valid: true },
  { label: "256 UTF-8 bytes", requestId: "é".repeat(128), valid: true },
  { label: "over 256 UTF-8 bytes", requestId: "é".repeat(129), valid: false },
  { label: "Unicode whitespace at the edge", requestId: "\u00A0id", valid: false },
  { label: "an embedded control", requestId: "id\u0085inside", valid: false },
  { label: "an empty ID", requestId: "", valid: false },
])("automatic decisions and confirmation requests agree on $label", ({ requestId, valid }) => {
  const identity = { jobId: op, client: c, requestId, requestHash: logoutId };
  const display = { appName: "app", method: "ping" };
  const digest = displayHash(display);
  const decision = { kind: "decision", ...identity, decision: { kind: "allow" } } as const;
  const pending = {
    kind: "approval_pending",
    ...identity,
    approvalFence: 1,
    display,
    displayHash: digest,
    expiryResponseEventId: op,
    validUntilMax: 500,
  } as const;
  const choice = {
    kind: "approval_choice",
    ...identity,
    approvalFence: 1,
    displayHash: digest,
    pendingSeq: 1,
    pendingAuthor: author,
    action: "once",
  } as const;
  for (const record of [decision, pending, choice]) {
    expect(isLogRecord(record, 2)).toBe(valid);
  }
});

test("v3 settings reapproval activates its original B and retains old-B logout through v4", () => {
  const state = emptyState();
  const restrict = {
    kind: "restrict",
    client: c,
    operationId: logoutId,
    effect: { kind: "logout", target: { kind: "legacy_row", signerKey: b, sessionGeneration: 4 } },
  } as const;
  applyRecord(state, approval, 1, 10, author, 3);
  applyRecord(state, restrict, 2, 11, author, 3);
  applyRecord(
    state,
    { kind: "confirm_session", operationId: op, sessionGeneration: 5, activationId: op },
    3,
    12,
    author,
    3,
  );
  applyRecord(state, { kind: "security_cursor", throughCursor: 22 }, 4, 13, author, 3);
  applyRecord(
    state,
    {
      kind: "decision",
      client: c,
      requestId: "auto",
      requestHash: op,
      jobId: logoutId,
      decision: { kind: "allow" },
      autoSign: { kind: 1, reservedAt: 14 },
      sessionBinding: {
        kind: "active",
        client: c,
        signerKey: b,
        sessionGeneration: 5,
        activationId: op,
      },
    },
    5,
    14,
    author,
    3,
  );
  applyRecord(
    state,
    {
      kind: "security_event",
      source: { sourceId: op, cursor: 21 },
      event: { kind: "device_added", actor: null, target: author },
      occurredAt: 12,
    },
    6,
    15,
    author,
    3,
  );
  const decoded = readCheckpoint(
    {
      state: checkpointState(state, [], 4),
      provisionalCount: 0,
      provisionalAt() {},
    },
    { seq: 6, hash: "12".repeat(32) },
  );
  const shared = decoded.shared;
  assert(shared !== undefined);
  const policy = shared.policy;
  assert(policy !== undefined);
  expect(policy.logout.get(logoutId)).toMatchObject({
    client: c,
    target: restrict.effect.target,
    originSeq: 2,
  });
  expect(policy.active.get(sessionKey(b, c))).toMatchObject({
    activationId: op,
    sessionGeneration: 5,
  });
  expect(decoded.clients.get(c)).toMatchObject({
    connected: true,
    permissionSeq: 1,
    permissionsV2: { signKinds: [1] },
  });
  expect(policy.cursor).toBe(22);
  expect(policy.autoSign.get(logoutId)).toEqual({ client: c, eventKind: 1, reservedAt: 14 });
  expect(policy.audit.get(op)).toMatchObject({ originSeq: 6, author, record: { occurredAt: 12 } });
  const snapshot: PermissionSnapshot = {
    head: { seq: 4, hash: "12".repeat(32) },
    anchor: new Uint8Array(),
    clients: new Map(),
    pending: new Map(),
    secrets: new Set(),
    currentRequest() {},
    shared,
  };
  const row = {
    client_key: c,
    signer_key: b,
    generation: 5,
    state: "known",
    updated_at: 13,
    updated_by: author,
  } as const;
  expect(sessionFor(snapshot, row, b)).toMatchObject({
    binding: { signerKey: b, activationId: op },
  });
  expect(sessionFor(snapshot, { ...row, signer_key: newB }, newB)).toEqual({
    logout: { kind: "legacy_row", signerKey: newB, sessionGeneration: 5 },
  });
});
