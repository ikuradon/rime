// oxlint-disable eslint/max-lines, eslint/max-lines-per-function, import/max-dependencies -- the wire, state and checkpoint rules of one display field
// L50（I6 PR 2）: connect の表示の申告（clientMetadata）を平文 v2 の待ち・履歴、checkpoint v3/v4 に通す。
// 正規の形、旧い digest、旧い選択の流用の拒否、checkpoint の往復（docs/i6-shared-switch.md §3）。
import { expect, test } from "vite-plus/test";
import { displayFor } from "../signer/shared-proposal.ts";
import { displayVariants, withClaimedClient } from "../signer/shared-display.ts";
import type { Nip46Request } from "../policy/index.ts";
import { claimedMeta, isClaimedMeta, toMeta } from "../ui/client-meta.ts";
import type { ApiClient } from "../api/index.ts";
import { checkpointState, readCheckpoint, writableCheckpointVersion } from "./checkpoint.ts";
import { isRecoveryCapsule, type RecoveryCapsule } from "./recovery-capsule.ts";
import { restore } from "./recovery.ts";
import { applyApprovalRecord, approvalKey, emptySharedState } from "./shared-state.ts";
import type {
  ApprovalChoice,
  ApprovalDisplay,
  ApprovalPending,
  HistoryCandidate,
  SharedState,
} from "./shared-types.ts";
import { displayHash, isApprovalRecord, isDisplay } from "./shared-wire.ts";
import { emptyState } from "./state.ts";
import { isLogRecord, updateRequired } from "./wire.ts";

const client = "cd".repeat(32);
const author = "de".repeat(32);
const signer = "ab".repeat(32);
const job = "11".repeat(32);
const base = { seq: 20, hash: "12".repeat(32) };

function connect(metadata?: { name?: string; url?: string }): Nip46Request {
  return {
    id: "connect-1",
    method: "connect",
    signer,
    secret: null,
    requestedPermissions: null,
    metadata:
      metadata === undefined
        ? null
        : { name: metadata.name ?? null, url: metadata.url ?? null, image: null },
  };
}

const claimed = { name: "Example Notes", host: "notes.example:8443" };
const legacyDisplay: ApprovalDisplay = { appName: "cdcdcdcd…cdcdcd", method: "connect" };
const newDisplay: ApprovalDisplay = { ...legacyDisplay, clientMetadata: claimed };

function pending(display: ApprovalDisplay, jobId = job, fence = 1): ApprovalPending {
  return {
    kind: "approval_pending",
    jobId,
    approvalFence: fence,
    client,
    requestId: "connect-1",
    requestHash: "22".repeat(32),
    display,
    displayHash: displayHash(display),
    expiryResponseEventId: "33".repeat(32),
    validUntilMax: 500,
  };
}

function choice(wait: ApprovalPending, pendingSeq: number): ApprovalChoice {
  return {
    kind: "approval_choice",
    jobId: wait.jobId,
    approvalFence: wait.approvalFence,
    client,
    requestId: wait.requestId,
    requestHash: wait.requestHash,
    displayHash: wait.displayHash,
    pendingSeq,
    pendingAuthor: author,
    action: "once",
    template: "minimal",
  };
}

function history(display: ApprovalDisplay, jobId: string): HistoryCandidate {
  return {
    kind: "job_history",
    jobId,
    executionFence: 2,
    responseEventId: "44".repeat(32),
    jobDeadline: 400,
    client,
    display,
    mode: "manual",
    result: "ok",
  };
}

test("the claim has one canonical form: omitted when empty, null only for the missing half", () => {
  expect(claimedMeta(toMeta(null, null))).toBeUndefined();
  expect(claimedMeta(toMeta("  ", "http://insecure.example"))).toBeUndefined();
  expect(claimedMeta(toMeta("Notes", null))).toEqual({ name: "Notes", host: null });
  expect(claimedMeta(toMeta(null, "https://Notes.Example:443/path?q"))).toEqual({
    name: null,
    host: "notes.example",
  });
  // 64 Unicode スカラーまでの NFC 名、絶対 HTTPS のホストと実効のポート。
  expect(claimedMeta(toMeta("e\u0301".repeat(70), "https://notes.example:8443/x"))).toEqual({
    name: "\u00E9".repeat(64),
    host: "notes.example:8443",
  });
  for (const value of [claimed, { name: "Notes", host: null }, { name: null, host: "[::1]:8443" }])
    expect(isClaimedMeta(value)).toBe(true);
  for (const value of [
    null,
    { name: null, host: null },
    { name: "Notes" },
    { name: "Notes", host: null, icon: "https://notes.example/icon.png" },
    { name: " Notes", host: null },
    { name: "e\u0301", host: null },
    { name: "x".repeat(65), host: null },
    { name: "A\u202EB", host: null },
    { name: null, host: "Notes.example" },
    { name: null, host: "notes.example:443" },
    { name: null, host: "notes.example/path" },
    { name: null, host: "user@notes.example" },
    { name: 1, host: null },
  ])
    expect(isClaimedMeta(value)).toBe(false);
});

test("a v2 display accepts only the canonical connect claim; v3 keeps its reading rule", () => {
  expect(isDisplay(newDisplay, 2)).toBe(true);
  expect(isDisplay({ ...legacyDisplay, clientMetadata: { name: "N", host: null } }, 2)).toBe(true);
  for (const clientMetadata of [
    null,
    { name: null, host: null },
    { ...claimed, extra: "unknown" },
    { name: "N\n", host: null },
  ])
    expect(isDisplay({ ...legacyDisplay, clientMetadata }, 2)).toBe(false);
  expect(isDisplay({ appName: "a", method: "ping", clientMetadata: claimed }, 2)).toBe(false);
  // 既存の v3 の読取り規則（null と、両方 null のオブジェクトも読む）を保つ。
  expect(isDisplay({ ...legacyDisplay, clientMetadata: null }, 3)).toBe(true);
  expect(isDisplay({ ...legacyDisplay, clientMetadata: { name: null, host: null } }, 3)).toBe(true);
  expect(isLogRecord(pending(newDisplay), 2)).toBe(true);
  expect(isLogRecord(history(newDisplay, job), 2)).toBe(true);
  expect(isLogRecord(history({ ...newDisplay, clientMetadata: null }, job), 2)).toBe(false);
});

test("an empty claim omits the field and keeps the digest of a build before L50", () => {
  // 旧いビルドが書いた表示と digest（項目そのものが無い）。
  const before = displayHash(legacyDisplay);
  for (const request of [
    connect(),
    connect({}),
    connect({ name: "\u200E\n", url: "ftp://notes.example" }),
  ]) {
    const display = withClaimedClient(displayFor(client, client, request), request);
    expect(display).toEqual(legacyDisplay);
    expect(Object.hasOwn(display, "clientMetadata")).toBe(false);
    expect(displayHash(display)).toBe(before);
    // v3 の書き手も同じ正規の形（両方 null のオブジェクトを作らない）。
    expect(displayFor(client, client, request, undefined, undefined, {})).toEqual(legacyDisplay);
  }
  const request = connect({ name: "Example Notes", url: "https://notes.example:8443/app" });
  const display = withClaimedClient(displayFor(client, client, request), request);
  expect(display).toEqual(newDisplay);
  expect(displayHash(display)).not.toBe(before);
  expect(displayVariants(display, request)).toEqual([legacyDisplay, newDisplay]);
  expect(displayVariants(legacyDisplay, request)).toEqual([legacyDisplay, newDisplay]);
  expect(displayVariants(legacyDisplay, connect())).toEqual([legacyDisplay]);
});

test("an old choice is never reused for an old display with the new claim added", () => {
  const old = pending(legacyDisplay);
  // 旧い表示に新しい値を継ぎ足しても、記録した digest は旧いまま: 待ちとして読めない。
  expect(isApprovalRecord({ ...old, display: newDisplay }, 2)).toBe(false);
  // 新しい表示の待ちに、旧い digest の選択は結び付かない。
  const state = emptySharedState();
  applyApprovalRecord(state, pending(newDisplay), { originSeq: 1, author, createdAt: 100 });
  expect(() => {
    applyApprovalRecord(state, choice(old, 1), { originSeq: 2, author, createdAt: 101 });
  }).toThrow("invalid permission log");
  // 元の表示の待ちと選択は、そのまま結び付く。
  const kept = emptySharedState();
  applyApprovalRecord(kept, old, { originSeq: 1, author, createdAt: 100 });
  applyApprovalRecord(kept, choice(old, 1), { originSeq: 2, author, createdAt: 101 });
  expect(kept.choices.get(approvalKey(old))?.record.displayHash).toBe(displayHash(legacyDisplay));
});

function carriedState() {
  const state = emptyState();
  const shared = emptySharedState();
  const waits = [
    pending(legacyDisplay, "51".repeat(32)),
    pending(newDisplay, "52".repeat(32)),
    pending(
      { ...legacyDisplay, clientMetadata: { name: null, host: "notes.example" } },
      "53".repeat(32),
    ),
  ];
  let seq = 0;
  for (const wait of waits) {
    seq += 1;
    applyApprovalRecord(shared, wait, { originSeq: seq, author, createdAt: 100 + seq });
    seq += 1;
    applyApprovalRecord(shared, choice(wait, seq - 1), {
      originSeq: seq,
      author,
      createdAt: 100 + seq,
    });
  }
  seq += 1;
  const candidate = history(newDisplay, "54".repeat(32));
  applyApprovalRecord(shared, candidate, { originSeq: seq, author, createdAt: 100 + seq });
  // 確定した履歴: 完了（申告つき）と、期限切れの待ち（申告つき）。
  shared.history.set("55".repeat(32), {
    record: history(newDisplay, "55".repeat(32)),
    originSeq: seq + 1,
    author,
    createdAt: 200,
    occurredAt: 200,
    sessionApplied: true,
  });
  shared.history.set("56".repeat(32), {
    record: pending(newDisplay, "56".repeat(32), 3),
    originSeq: seq + 2,
    author,
    createdAt: 150,
    occurredAt: 450,
    sessionApplied: false,
  });
  state.shared = shared;
  return state;
}

function digests(shared: SharedState | undefined) {
  return [...(shared?.choices.values() ?? [])].map(({ record }) => [
    record.jobId,
    record.displayHash,
  ]);
}

function read(state: Uint8Array) {
  return readCheckpoint({ state, provisionalCount: 0, provisionalAt() {} }, base);
}

test("new v2 waits, choices and history round-trip checkpoint v3 to v4 with digests and seq", () => {
  const original = carriedState();
  const v3 = read(checkpointState(original, [], 3));
  expect(v3.shared).toEqual(original.shared);
  const v4 = read(checkpointState(v3, [], 4));
  expect(v4.shared?.policy).toBeDefined();
  expect({ ...v4.shared, policy: undefined }).toEqual({ ...original.shared });
  expect(digests(v4.shared)).toEqual(digests(original.shared));
  expect(digests(v4.shared)).toHaveLength(3);
  // v4 から v4 へもそのまま。
  expect(read(checkpointState(v4, [], 4)).shared).toEqual(v4.shared);
});

test("checkpoint v4 reads existing bound approvals and v3 history next to carried v2 history", () => {
  const state = emptyState();
  const shared = emptySharedState();
  const binding = { kind: "begin", signerKey: signer, client, baseGeneration: 0 } as const;
  const bound: ApprovalPending = {
    ...pending({ ...legacyDisplay, clientMetadata: { name: null, host: null } }),
    sessionBinding: binding,
  };
  bound.displayHash = displayHash(bound.display);
  applyApprovalRecord(shared, bound, { originSeq: 1, author, createdAt: 101 });
  applyApprovalRecord(
    shared,
    { ...choice(bound, 1), sessionBinding: binding },
    { originSeq: 2, author, createdAt: 102 },
  );
  const signed: ApprovalDisplay = {
    appName: "a",
    method: "sign_event",
    eventKind: 1,
    summary: "kind 1",
    signingEventId: "66".repeat(32),
  };
  applyApprovalRecord(shared, history(signed, "57".repeat(32)), {
    originSeq: 3,
    author,
    createdAt: 103,
  });
  applyApprovalRecord(shared, history(newDisplay, "58".repeat(32)), {
    originSeq: 4,
    author,
    createdAt: 104,
  });
  state.shared = shared;
  const v4 = read(checkpointState(state, [], 4));
  expect({ ...v4.shared, policy: undefined }).toEqual({ ...shared });
  // 束縛の無い待ちが v3 の表示を持てば、束縛で選んだ v2 の検証で拒む（clientMetadata から版を推定しない）。
  const unbound = emptyState();
  unbound.shared = emptySharedState();
  const plain = { ...bound };
  delete plain.sessionBinding;
  applyApprovalRecord(unbound.shared, plain, { originSeq: 1, author, createdAt: 101 });
  expect(() => read(checkpointState(unbound, [], 4))).toThrow("invalid permission log");
});

test("mixed unknown fields in a carried claim stop checkpoint reading", () => {
  for (const clientMetadata of [
    { ...claimed, icon: "https://notes.example/icon.png" },
    { name: null, host: null },
    null,
  ]) {
    const state = emptyState();
    state.shared = emptySharedState();
    applyApprovalRecord(state.shared, pending({ ...legacyDisplay, clientMetadata }), {
      originSeq: 1,
      author,
      createdAt: 101,
    });
    for (const version of [3, 4] as const)
      expect(() => read(checkpointState(state, [], version))).toThrow("invalid permission log");
  }
});

test("a recovery capsule round-trips the claimed displays with their seq and digests", () => {
  const state = carriedState();
  const row = { state, plaintextVersion: 2 } as const;
  const capsule: RecoveryCapsule = {
    kitKey: author,
    head: base,
    state: checkpointState(state, [], writableCheckpointVersion(2, row)),
    pending: [],
    grant: new Uint8Array([1]),
  };
  expect(isRecoveryCapsule(capsule)).toBe(true);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- restore reads only the protocol
  const restored = restore(capsule, { api: { protocol: 2 } as ApiClient });
  expect(restored.shared).toEqual(state.shared);
  expect(digests(restored.shared)).toEqual(digests(state.shared));
  // The legacy (API 1) kit refuses to export the v2 records.
  expect(() => writableCheckpointVersion(1, row)).toThrow(updateRequired);
});
