// oxlint-disable typescript/no-unsafe-type-assertion -- a stub stands in for the WASM and the server
// t508: a new connection takes the place of the old one, whenever it is confirmed (docs/architecture.md 4.4.7).
import type { SyncHead, SyncRules } from "@rime/api-types";
import { syncRulesManifest } from "../../../../../packages/api-types/src/sync-rules-manifest.ts";
import { expect, test } from "vite-plus/test";
import { readLatest, type Reader } from "./read.ts";
import { emptyState } from "./state.ts";
import { recordTags } from "./record-tags.ts";
import type { LocalLog } from "./store.ts";
import type { LogRecord, PermissionsV2 } from "./types.ts";
import { encodeLogRecord } from "./wire.ts";

const id = "aa".repeat(32);
const client = "11".repeat(32);
const settingsOperation = "22".repeat(32);
const peer = "33".repeat(32);
const job = "44".repeat(32);
const grantJob = "55".repeat(32);
const oldScope: PermissionsV2 = { signKinds: [1, 6, 7, 16, 1111], crypto: [], decryptAll: true };

// oxlint-disable-next-line typescript/no-unsafe-assignment -- the embedded manifest is checked in CI
const { rules }: { rules: (SyncRules & { basis: string })[] } = JSON.parse(syncRulesManifest);
const position = rules.findIndex(({ basis }) => basis.startsWith("t508: "));
const added = rules[position]?.rules_id;
const previous = rules[position - 1]?.rules_id;

const connectedWith = (permissionsV2: PermissionsV2): LogRecord[] => [
  {
    kind: "approve_session",
    client,
    operationId: settingsOperation,
    expectedGeneration: 0,
    effect: { kind: "reauthorize", permissionsV2 },
  },
  { kind: "confirm_session", operationId: settingsOperation },
];
const connect: LogRecord = {
  kind: "decision",
  client,
  requestId: job,
  requestHash: id,
  jobId: job,
  decision: { kind: "allow" },
  effect: { kind: "connect", permissionsV2: { signKinds: [1], crypto: [] } },
  outbound: { executionFence: 5, jobDeadline: 2000 },
};
const connectHistory: LogRecord = {
  kind: "job_history",
  jobId: job,
  executionFence: 5,
  jobDeadline: 2000,
  responseEventId: id,
  client,
  display: { appName: "app", method: "connect" },
  mode: "manual",
  result: "ok",
};
const grant: LogRecord = {
  kind: "decision",
  client,
  requestId: "always",
  requestHash: id,
  jobId: grantJob,
  decision: { kind: "allow" },
  effect: {
    kind: "grant",
    permissionsV2: { signKinds: [], crypto: [{ method: "nip44_encrypt", peer }] },
  },
};
const confirm = (jobId: string): LogRecord => ({ kind: "confirm", jobId });

const free = () => {};
const tag = () => id;
const keys = { requestTag: tag, uniqueTag: tag, secretTag: tag, free };
const headAt = (seq: number): SyncHead => ({ seq, hash: seq.toString(16).padStart(64, "0") });

/** Records of API 1 carry `permissions` without a scope for each peer. */
const versionOf = (record: LogRecord): 1 | 2 =>
  "effect" in record && record.effect !== undefined && "permissions" in record.effect ? 1 : 2;

const anchorAt = (seq: number): object => ({
  head: headAt(seq),
  toBytes: () => new Uint8Array([seq]),
  extend: ([header]: { seq: number }[]) => anchorAt(header?.seq ?? 0),
  free,
});

const entryOf = (record: LogRecord, index: number, rulesId: string | undefined) => ({
  kind: "record",
  record: {
    header: {
      account_id: id,
      author_key: id,
      epoch: 1,
      seq: index + 1,
      created_at: 1000 + index,
      unique_tags: recordTags(keys as unknown as Parameters<typeof recordTags>[0], record),
      rules_id: rulesId,
    },
    ciphertext: "",
  },
});

const openWith = (plaintexts: Uint8Array[]) => ({
  TrustAnchor: { fromBytes: ([seq = 0]: Uint8Array) => anchorAt(seq) },
  openWrap: () => keys,
  openRecord: (...[, , , { header }]: [unknown, unknown, unknown, { header: SyncHead }]) => ({
    head: headAt(header.seq),
    plaintext: plaintexts[header.seq - 1],
    free,
  }),
});

/**
 * Encodes the records and reads them back as one log. Only the current rules can sign, so the chain of signed
 * headers is stubbed; `lastRules` is what the header of the last record names.
 */
async function clientAfter(records: LogRecord[], lastRules = added) {
  const entries = records.map((record, index) =>
    entryOf(record, index, index === records.length - 1 ? lastRules : added),
  );
  const reply = { head: headAt(records.length), records: entries };
  const wrap = { epoch: 1, recipient_key: id, sender_key: id, sealed: "" };
  const request = (_: string, target: string) =>
    Promise.resolve(target.endsWith("/wraps") ? { wraps: [wrap] } : reply);
  const reader = {
    accountId: id,
    key: { publicKey: id },
    api: { request },
    wasm: openWith(records.map((record) => encodeLogRecord(record, versionOf(record)))),
  } as unknown as Reader;
  const row: LocalLog = {
    anchor: new Uint8Array(1),
    head: headAt(0),
    epoch: 1,
    members: [id],
    wrap,
    state: emptyState(),
    entries: new Map(),
  };
  await readLatest(reader, row, records.length);
  return row.state?.clients.get(client);
}

test("a new connection confirmed late replaces the old permissions, also after a single grant", async () => {
  const late = [connect, connectHistory, grant, confirm(grantJob), confirm(job)];
  expect(await clientAfter([...connectedWith(oldScope), ...late])).toMatchObject({
    connected: true,
    connectionSeq: 3,
    permissionsV2: { signKinds: [1], crypto: [] },
  });
  expect((await clientAfter([...connectedWith(oldScope), ...late]))?.permissionsV2).toEqual({
    signKinds: [1],
    crypto: [],
  });
  // A single grant that settles after the new connection adds to the scope chosen for it.
  const other = [connect, connectHistory, grant, confirm(job), confirm(grantJob)];
  expect((await clientAfter([...connectedWith(oldScope), ...other]))?.permissionsV2).toEqual({
    signKinds: [1],
    crypto: [{ method: "nip44_encrypt", peer }],
  });
});

test.each([
  ["a kind of the new scope", { kind: "revoke_scope", scope: { signKind: 1 } }, []],
  ["another kind", { kind: "revoke_scope", scope: { signKind: 7 } }, [1]],
  ["everything", { kind: "revoke" }, []],
] as const)(
  "a restriction (%s) after the approval stands, and nothing outside the new scope is left",
  async (_, effect, signKinds) => {
    const app = await clientAfter([
      ...connectedWith(oldScope),
      connect,
      connectHistory,
      { kind: "restrict", client, operationId: id, effect },
      confirm(job),
    ]);
    expect(app?.permissionsV2).toEqual({ signKinds, crypto: [] });
  },
);

test("a logout after the approval ends the app, and a cancelled attempt changes nothing", async () => {
  const ended = await clientAfter([
    ...connectedWith(oldScope),
    connect,
    connectHistory,
    { kind: "restrict", client, operationId: id, effect: { kind: "logout" } },
    confirm(job),
  ]);
  expect(ended?.connected).toBe(false);
  const failed = [...connectedWith(oldScope), connect, { kind: "cancel", jobId: job } as const];
  expect((await clientAfter(failed))?.permissionsV2).toEqual(oldScope);
});

// The previous build reads this log too, so both builds have to end with the same permissions.
test("a confirmation signed under the rules before is folded as before", async () => {
  const late = [connect, connectHistory, grant, confirm(grantJob), confirm(job)];
  const basic = connectedWith({ signKinds: [1, 7], crypto: [] });
  expect(typeof previous).toBe("string");
  expect((await clientAfter([...basic, ...late], previous))?.permissionsV2).toEqual({
    signKinds: [1, 7],
    crypto: [{ method: "nip44_encrypt", peer }],
  });
});

test("a version 1 connection confirmed after a revocation brings nothing back", async () => {
  const legacy: LogRecord = {
    kind: "decision",
    client,
    requestId: job,
    requestHash: id,
    jobId: job,
    decision: { kind: "allow" },
    effect: {
      kind: "connect",
      permissions: { methods: ["sign_event"], kinds: [{ from: 1, to: 1 }] },
    },
  };
  const app = await clientAfter([
    ...connectedWith({ signKinds: [7], crypto: [] }),
    legacy,
    { kind: "restrict", client, operationId: id, effect: { kind: "revoke" } },
    confirm(job),
  ]);
  expect(app?.permissions).toEqual({ methods: [], kinds: [] });
});
