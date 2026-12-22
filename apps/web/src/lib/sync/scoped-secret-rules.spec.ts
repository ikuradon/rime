// oxlint-disable typescript/no-unsafe-type-assertion -- a stub stands in for the WASM and the server
import type { SyncEntry, SyncHead, SyncRules } from "@rime/api-types";
import { syncRulesManifest } from "../../../../../packages/api-types/src/sync-rules-manifest.ts";
import { expect, test } from "vite-plus/test";
import { checkpointState } from "./checkpoint.ts";
import { readLatest, type Reader } from "./read.ts";
import { applyRecord, emptyState } from "./state.ts";
import type { LocalLog } from "./store.ts";
import type { LogRecord } from "./types.ts";
import { encodeLogRecord, InvalidLog, updateRequired } from "./wire.ts";

// Only the current rules can sign, so the public chain is stubbed: these entries differ in the rules their header names.
const id = "aa".repeat(32);
const secret = "5e".repeat(32);
const permissions = { signKinds: [1], crypto: [] };
const scoped: LogRecord = {
  kind: "issue_secret",
  secret,
  permissionsV2: permissions,
  expiresAt: 1600,
};
const cancel: LogRecord = { kind: "cancel_secret", secret };
const start: SyncHead = { seq: 0, hash: "00".repeat(32) };
const head: SyncHead = { seq: 1, hash: "11".repeat(32) };

// oxlint-disable-next-line typescript/no-unsafe-assignment -- the embedded manifest is checked in CI
const { rules }: { rules: (SyncRules & { basis: string })[] } = JSON.parse(syncRulesManifest);
const position = rules.findIndex(({ basis }) => basis.startsWith("t507: 範囲と期限のある"));
const added = rules[position]?.rules_id;
const previous = rules[position - 1]?.rules_id;
const latest = rules.at(-1)?.rules_id;

const free = () => {};
const tag = () => secret;
const wrap = { epoch: 1, recipient_key: id, sender_key: id, sealed: "" };

function serve(rulesId: string | undefined, kind: SyncEntry["kind"]) {
  const header = {
    account_id: id,
    author_key: id,
    epoch: kind === "checkpoint" ? 2 : 1,
    seq: 1,
    created_at: 1000,
    unique_tags: [secret],
    ...(rulesId === undefined ? {} : { rules_id: rulesId }),
  };
  const info = { epoch: 2, member_version: 1, base: start, part_count: 0, wrap_count: 1 };
  const entry =
    kind === "checkpoint"
      ? { kind, header, checkpoint: info }
      : { kind, record: { header, ciphertext: "" } };
  return (_: string, target: string) =>
    Promise.resolve(target.endsWith("/wraps") ? { wraps: [wrap] } : { head, records: [entry] });
}

function openWith(plaintext: Uint8Array) {
  const next = { head, toBytes: () => new Uint8Array(1), free };
  const opened = {
    state: plaintext,
    members: [id],
    carriedTags: [],
    provisionalCount: 0,
    provisionalAt() {},
    anchor: () => next,
    free,
  };
  const anchor = { ...next, extend: () => next, follow: () => next, open: () => opened };
  return {
    TrustAnchor: { fromBytes: () => anchor },
    checkCheckpointInfo() {},
    openWrap: () => ({ uniqueTag: tag, secretTag: tag, free }),
    openRecord: () => ({ head, plaintext, free }),
  };
}

/** Reads one entry on an empty log, with a signed header that names `rulesId`. */
async function read(
  rulesId: string | undefined,
  plaintext: Uint8Array,
  kind: SyncEntry["kind"] = "record",
) {
  const reader = {
    accountId: id,
    key: { publicKey: id },
    api: { request: serve(rulesId, kind) },
    wasm: openWith(plaintext.slice()),
  } as unknown as Reader;
  const row: LocalLog = {
    anchor: new Uint8Array(1),
    head: start,
    epoch: 1,
    members: [id],
    wrap,
    state: emptyState(),
    entries: new Map(),
  };
  await readLatest(reader, row, 1);
  return row.state;
}

const older = [["the rules before them", previous] as const, ["no rules", undefined] as const];
const newer = [
  ["the rules that added them", added] as const,
  ["the current rules", latest] as const,
];

const checkpoint = () => {
  const state = emptyState();
  applyRecord(state, scoped, 1, 1000, id, 2);
  return checkpointState(state, [], 3);
};

test("the manifest names the rules that added scoped secrets and the rules before them", () => {
  expect([added, previous, latest].every((rulesId) => typeof rulesId === "string")).toBe(true);
});

test.each(newer)("a scoped secret and its cancellation are read under %s", async (_, rulesId) => {
  expect((await read(rulesId, encodeLogRecord(scoped, 2)))?.bunker?.secret).toBe(secret);
  await expect(read(rulesId, encodeLogRecord(cancel, 2))).resolves.toBeDefined();
  expect((await read(rulesId, checkpoint(), "checkpoint"))?.bunker).toEqual({
    secret,
    permissions,
    expiresAt: 1600,
    author: id,
  });
});

// Exactly what the reader before them did, so a published repair over such an entry can still be read again.
test.each(older)("nothing new is accepted under %s", async (_, rulesId) => {
  await expect(read(rulesId, encodeLogRecord(scoped, 2))).rejects.toThrow(InvalidLog);
  await expect(read(rulesId, encodeLogRecord(cancel, 2))).rejects.toBe(updateRequired);
  const legacy = await read(rulesId, encodeLogRecord({ kind: "issue_secret", secret }, 2));
  expect(legacy?.secrets.has(secret)).toBe(true);
  // That reader accepted the checkpoint without looking at the new field.
  const carried = await read(rulesId, checkpoint(), "checkpoint");
  expect(carried).toBeDefined();
  expect(carried?.bunker).toBeUndefined();
});
