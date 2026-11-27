import { expect, test } from "vite-plus/test";
import { ApiClient } from "../api/index.ts";
import { checkpointState, readCheckpoint, writableCheckpointVersion } from "./checkpoint.ts";
import { restore } from "./recovery.ts";
import type { RecoveryCapsule } from "./recovery-capsule.ts";
import { emptySharedState } from "./shared-state.ts";
import { applyRecord, emptyState } from "./state.ts";
import type { SessionApproval } from "./types.ts";
import { encodeLogRecord, updateRequired } from "./wire.ts";

const signerKey = "a1".repeat(32);
const kitKey = "b2".repeat(32);
const approval: SessionApproval = {
  kind: "approve_session",
  signerKey,
  client: "c3".repeat(32),
  operationId: "d4".repeat(32),
  expectedGeneration: 1,
  effect: { kind: "reauthorize", permissionsV2: { signKinds: [1], crypto: [] } },
};

function api(protocol: 1 | 2) {
  return new ApiClient("https://rime.example", undefined, undefined, undefined, protocol);
}

function capsule(version: 2 | 3 | 4): RecoveryCapsule {
  return {
    kitKey,
    head: { seq: 1, hash: "ab".repeat(32) },
    state: checkpointState(emptyState(), [], version),
    pending: [],
    grant: new Uint8Array([1]),
  };
}

test("restore accepts capsules within the current writer version", () => {
  expect(restore(capsule(2), { api: api(1) }).pending.size).toBe(0);
  expect(restore(capsule(3), { api: api(2) }).pending.size).toBe(0);
});

test("older writers reject a newer capsule format or a newer provisional record", () => {
  const newer = capsule(4);
  expect(
    readCheckpoint(
      { state: newer.state.slice(), provisionalCount: 0, provisionalAt: () => void 0 },
      newer.head,
    ).shared?.policy,
  ).toBeDefined();
  expect(() => restore(newer, { api: api(2), signerKey })).toThrow(updateRequired);
  expect(() => restore(capsule(3), { api: api(1), signerKey })).toThrow(updateRequired);
  const mixed = capsule(3);
  mixed.pending.push({ seq: 1, id: approval.operationId, content: encodeLogRecord(approval, 3) });
  expect(() => restore(mixed, { api: api(2), signerKey })).toThrow(updateRequired);
});

test("a writer checks v3 provisionals and policy even without a cached version watermark", () => {
  const state = emptyState();
  applyRecord(state, approval, 1, 10, kitKey, 3);
  expect(() => writableCheckpointVersion(2, { state })).toThrow(updateRequired);
  const newer = capsule(4);
  const policy = readCheckpoint(
    { state: newer.state, provisionalCount: 0, provisionalAt: () => void 0 },
    newer.head,
  );
  expect(() => writableCheckpointVersion(2, { state: policy })).toThrow(updateRequired);
  const shared = { ...emptyState(), shared: emptySharedState() };
  expect(() => writableCheckpointVersion(1, { state: shared })).toThrow(updateRequired);
  expect(writableCheckpointVersion(2, { state: shared })).toBe(3);
});
