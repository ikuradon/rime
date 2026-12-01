/* oxlint-disable eslint/max-lines-per-function, eslint/max-lines, eslint/max-classes-per-file, import/max-dependencies -- one chained fake log and transport for the provisional stage and the PR-1 reader */
// oxlint-disable vitest/no-conditional-in-test, eslint/no-await-in-loop -- the fake transport and log select the step; table cases run one after another
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { ClientSession, SyncHead } from "@rime/api-types";
import { ApiClient } from "../api/index.ts";
import type {
  AppendResult,
  LogDecision,
  PermissionLog,
  PermissionSnapshot,
  VerifiedSuccessor,
} from "../sync/index.ts";
import { continueApproval, discardUnverifiable } from "./client-approval.ts";
import { loadPending, writeCopy, type PendingApproval } from "./client-pending.ts";
import { provisionalStatus } from "./client-reapproval.ts";
import {
  ApprovalNewer,
  ApprovalNotRecorded,
  ApprovalStopped,
  ApprovalUnconfirmed,
  approveClient,
  CancelPending,
  ProvisionalUnknown,
  reapprovalOutcome,
  resumeApprovals,
  type ClientSettings,
} from "./clients.ts";
import { required, storage, stubStorage } from "./flow-support.ts";
import * as pr1Approval from "./pr1-reader/client-approval.ts";
import * as pr1Pending from "./pr1-reader/client-pending.ts";
import * as pr1Reapproval from "./pr1-reader/client-reapproval.ts";

/*
 * I3b-2t PR-2（設計 5.1.1）: provisional の段階（P が分からない）を、位置と hash の鎖を持つ偽のログで細かく確かめる
 * （実サーバの試験は client-append-recheck.integration.spec.ts）。後半は、PR-1 の読み手（`pr1-reader/`、PR #108 の
 * 固定の写し）と PR-2 の写しの共存（R5）。
 */

const ACCOUNT = "aa".repeat(32);
const SIGNER = "cc".repeat(32);
const DEVICE = "dd".repeat(32);
const CLIENT = "ab".repeat(32);
const NOW = 1_800_000_000;
const permissions = { methods: ["sign_event" as const], kinds: [{ from: 1, to: 1 }] };
const shownRow = { generation: 1, basis: NOW - 60 };

beforeEach(() => {
  stubStorage();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Entry = { parent: SyncHead; record: LogDecision | "checkpoint" };

/** 親が `after` と同じ位置と hash のときだけ、その後続を返す（LogStore の照合と同じ条件）。 */
function successorIn(
  entries: ReadonlyMap<number, Entry>,
  unreadable: ReadonlySet<number>,
  head: SyncHead,
  after: SyncHead,
): VerifiedSuccessor | undefined {
  const entry = entries.get(after.seq + 1);
  const linked =
    entry !== undefined &&
    !unreadable.has(after.seq + 1) &&
    after.seq < head.seq &&
    entry.parent.seq === after.seq &&
    entry.parent.hash === after.hash;
  if (!linked) return undefined;
  return entry.record === "checkpoint"
    ? { kind: "checkpoint", seq: after.seq + 1 }
    : { kind: "record", seq: after.seq + 1, record: structuredClone(entry.record) };
}

const hashOf = (seq: number, chain = "c") => `${chain}${seq.toString(16)}`.padEnd(64, "0");

/** 一意のタグ（記録の種類ごとの operationId）。世代ごとに数え直す。 */
function tagOf(decision: LogDecision): string | undefined {
  if (decision.kind === "approve_session") return `approve:${decision.operationId}`;
  if (decision.kind === "confirm_session" || decision.kind === "cancel_session")
    return `resolve:${decision.operationId}`;
  if (decision.kind === "restrict") return `restrict:${decision.operationId}`;
  return undefined;
}

/**
 * 位置と hash の鎖を持つ偽の権限ログ。追記はタグ → head の順に照合し（サーバの append_sync と同じ順）、
 * 各位置に親の head を持つ。`successorOf` は、親が同じ位置と hash のときだけ返す。
 */
class ChainLog implements PermissionLog {
  head: SyncHead = { seq: 10, hash: hashOf(10) };
  readonly entries = new Map<number, Entry>();
  readonly pending = new Map<string, { originSeq: number; record: LogDecision }>();
  readonly connection = new Map<string, number>();
  readonly tags = new Map<string, number>();
  readonly landed: LogDecision[] = [];
  /** この種類の追記は、着いても応答を失う（lost）か、届かない（drop）。 */
  readonly faults = new Map<LogDecision["kind"], "lost" | "drop">();
  /** 厳密な後続を読めない位置（チェックポイントより前で消えた、など）。 */
  readonly unreadable = new Set<number>();
  unavailable = false;

  private land(record: LogDecision | "checkpoint"): number {
    const parent = this.head;
    const seq = parent.seq + 1;
    this.entries.set(seq, { parent, record });
    this.head = { seq, hash: hashOf(seq) };
    if (record === "checkpoint") {
      this.tags.clear();
      return seq;
    }
    this.landed.push(record);
    const tag = tagOf(record);
    if (tag !== undefined) this.tags.set(tag, seq);
    if (record.kind === "approve_session")
      this.pending.set(record.operationId, { originSeq: seq, record });
    if (record.kind === "confirm_session" || record.kind === "cancel_session") {
      const pending = this.pending.get(record.operationId);
      this.pending.delete(record.operationId);
      if (record.kind === "confirm_session" && pending?.record.kind === "approve_session")
        this.connection.set(pending.record.client, pending.originSeq);
    }
    return seq;
  }

  /** 別のタブ・端末の追記（head が進む）。 */
  elsewhere(record: LogDecision): number {
    return this.land(record);
  }

  /** 世代のチェックポイント（未解決の仮記録は持ち越し、タグは数え直し）。 */
  checkpoint(): number {
    return this.land("checkpoint");
  }

  catchUp() {
    if (this.unavailable)
      return Promise.resolve({ result: "unavailable", reason: "transport" } as const);
    return Promise.resolve({ result: "current", snapshot: this.snapshot() } as const);
  }

  snapshot(): PermissionSnapshot {
    const connection = new Map(this.connection);
    const entries = new Map(this.entries);
    const unreadable = new Set(this.unreadable);
    const head = { ...this.head };
    return {
      head,
      anchor: new Uint8Array(),
      clients: new Map(),
      pending: new Map(this.pending),
      secrets: new Set(),
      connectionSeq: (client) => connection.get(client) ?? 0,
      lastNarrowing: () => 0,
      successorOf: (after) => successorIn(entries, unreadable, head, after),
      // oxlint-disable-next-line unicorn/no-useless-undefined -- 偽のログは、処理中の要求を持たない
      currentRequest: () => undefined,
    };
  }

  appendDecision(after: PermissionSnapshot, decision: LogDecision): Promise<AppendResult> {
    const fault = this.faults.get(decision.kind);
    if (fault === "drop") return Promise.resolve({ result: "unavailable", reason: "transport" });
    const tag = tagOf(decision);
    const taken = tag === undefined ? undefined : this.tags.get(tag);
    if (taken !== undefined) {
      const entry = required(this.entries.get(taken), "taken entry");
      return Promise.resolve({
        result: "tag_taken",
        seq: taken,
        collision: {
          kind: "record",
          record: entry.record === "checkpoint" ? decision : entry.record,
          matchedTags: [tag ?? ""],
        },
      });
    }
    if (after.head.seq !== this.head.seq || after.head.hash !== this.head.hash)
      return Promise.resolve({ result: "behind", head: this.head.seq });
    const seq = this.land(decision);
    if (fault === "lost") return Promise.resolve({ result: "unavailable", reason: "transport" });
    return Promise.resolve({ result: "appended", seq });
  }

  issueBunkerSecret() {
    return Promise.resolve({ result: "unavailable", reason: "transport" } as const);
  }

  rotateEpoch() {
    return Promise.resolve({ result: "unavailable", reason: "transport" } as const);
  }
}

const accepted = (generation: number): ClientSession => ({
  client_key: CLIENT,
  signer_key: SIGNER,
  state: "known",
  generation,
  updated_at: NOW,
  updated_by: DEVICE,
});

/** 開始の要求の応答を順に返す通信。送った回数を数える。 */
function fakeApi(replies: (() => Response)[] = []) {
  const starts: number[] = [];
  const transport = vi.fn<typeof fetch>((input, options) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.pathname === "/v1/server")
      return Promise.resolve(
        Response.json({
          api_version: 1,
          server_time: NOW,
          server_version: "test",
          vapid_public_key: "",
          relay_url: "wss://rime.example/relay",
          registration: "open",
        }),
      );
    if (url.pathname === "/v1/sessions" && options?.method === "POST") {
      starts.push(starts.length);
      return Promise.resolve(replies.shift()?.() ?? Response.json(accepted(2)));
    }
    return Promise.reject(new Error(`unexpected ${url.pathname}`));
  });
  const signer = { publicKey: DEVICE, signRequest: () => "Rime test" };
  const api = new ApiClient("https://rime.example", 1, signer, transport, "https://rime.example");
  return { api, starts };
}

function settingsWith(log: ChainLog, api: ApiClient): ClientSettings {
  return { api, log, accountId: ACCOUNT, signerKey: SIGNER };
}

const conflict = () =>
  Response.json({ error: { code: "conflict", message: "conflict" } }, { status: 409 });

const key = (operationId: string, version: number) =>
  `rime.settings-approval/${version}/${ACCOUNT}/${operationId}`;

/** 仮記録の追記の結果を分からなくして承認を始め、残った provisional の写しを返す。 */
async function provisionalCopy(
  log: ChainLog,
  settings: ClientSettings,
  fault: "lost" | "drop",
): Promise<{ op: PendingApproval; failure: unknown }> {
  log.faults.set("approve_session", fault);
  // 照合の送り直しも同じ失敗にするため、ログを読めなくして、すぐ後の照合を止める。
  let recorded: PendingApproval | undefined;
  const originalCatchUp = log.catchUp.bind(log);
  let calls = 0;
  log.catchUp = () => {
    calls += 1;
    // 最初の 1 回（仮記録を書く前の読み）だけ読める。そのあとの照合は読めない。
    return calls === 1
      ? originalCatchUp()
      : Promise.resolve({ result: "unavailable", reason: "transport" } as const);
  };
  const failure = await approveClient(
    settings,
    CLIENT,
    "reauthorize",
    permissions,
    shownRow,
    undefined,
    (op) => {
      recorded = op;
    },
  ).catch((cause: unknown) => cause);
  log.catchUp = originalCatchUp;
  log.faults.delete("approve_session");
  return { op: required(recorded, "the provisional copy"), failure };
}

// ───── provisional: sentHead の厳密な後続で P を決める ─────

test("provisional: an ambiguous provisional append leaves a version-2 provisional copy with sentHead; it is not a stop", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const { op, failure } = await provisionalCopy(log, settings, "lost");
  expect(op).toMatchObject({ stage: "provisional", sentHead: { seq: 10, hash: hashOf(10) } });
  expect(op.provisionalSeq).toBeUndefined();
  expect(failure).not.toBeInstanceOf(ApprovalStopped);
  expect(failure).toMatchObject({ saved: true, op: { operationId: op.operationId } });
  expect(starts).toEqual([]);
  expect(JSON.parse(required(storage.get(key(op.operationId, 2)), "v2 copy"))).toMatchObject({
    v: 2,
    stage: "provisional",
  });
  expect(await reapprovalOutcome(settings, op, failure)).toBe("unconfirmed");
});

test("provisional: X found unresolved (also after a checkpoint) gives P from the log; the start is sent once", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "lost");
  log.checkpoint();
  await expect(resumeApprovals(settings)).resolves.toBe(1);
  expect(starts).toHaveLength(1);
  expect(log.landed.filter((record) => record.kind === "approve_session")).toHaveLength(1);
  expect(log.connection.get(CLIENT)).toBe(11);
  // 同じ写しをメモリに持つ別のタブ: もう解決しているので、何も送らずに確定と判定する。
  await expect(continueApproval(settings, op)).resolves.toBeUndefined();
  expect(starts).toHaveLength(1);
  expect(log.landed.filter((record) => record.kind === "approve_session")).toHaveLength(1);
});

test("provisional: when the head is still sentHead, the same conditional append is sent again to the same head; a raced tag_taken is the same P", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "drop");
  expect(log.head.seq).toBe(10);
  await expect(continueApproval(settings, op)).resolves.toMatchObject({ generation: 2 });
  expect(log.landed.map((record) => record.kind)).toEqual(["approve_session", "confirm_session"]);
  expect(starts).toHaveLength(1);

  // 同じ head で送り直したら、別のタブの送り直しが先に着いていた（tag_taken）: 同じ記録の P として進む。
  const second = new ChainLog();
  const other = fakeApi();
  const tab = settingsWith(second, other.api);
  const pending = await provisionalCopy(second, tab, "drop");
  const append = second.appendDecision.bind(second);
  second.appendDecision = (after, decision) => {
    if (decision.kind === "approve_session") {
      second.elsewhere(decision);
      second.appendDecision = append;
    }
    return append(after, decision);
  };
  await expect(continueApproval(tab, pending.op)).resolves.toMatchObject({ generation: 2 });
  expect(second.landed.filter((record) => record.kind === "approve_session")).toHaveLength(1);
  expect(second.connection.get(CLIENT)).toBe(11);
});

test("provisional: a raced record of the same operation with another content is never confirmed; it is cancelled", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "drop");
  const append = log.appendDecision.bind(log);
  log.appendDecision = (after, decision) => {
    if (decision.kind === "approve_session") {
      log.elsewhere({ ...decision, expectedGeneration: 7 });
      log.appendDecision = append;
    }
    return append(after, decision);
  };
  await expect(continueApproval(settings, op)).rejects.toBeInstanceOf(ApprovalStopped);
  expect(starts).toEqual([]);
  expect(log.landed.map((record) => record.kind)).toEqual(["approve_session", "cancel_session"]);
  expect(log.connection.get(CLIENT)).toBeUndefined();
});

test("provisional: a successor that is another record (or a checkpoint) means X was not written and never will be", async () => {
  for (const move of ["record", "checkpoint"] as const) {
    stubStorage();
    const log = new ChainLog();
    const { api, starts } = fakeApi();
    const settings = settingsWith(log, api);
    const { op } = await provisionalCopy(log, settings, "drop");
    if (move === "record")
      log.elsewhere({
        kind: "restrict",
        client: CLIENT,
        effect: { kind: "revoke" },
        operationId: "r".repeat(32),
      });
    else log.checkpoint();
    // 書かない照合（画面の再判定）も、再開も、同じ結果。どちらも仮記録を書かない。
    expect(await reapprovalOutcome(settings, op)).toBe("not_recorded");
    writeCopy(settings, op);
    await expect(resumeApprovals(settings)).rejects.toBeInstanceOf(ApprovalNotRecorded);
    await expect(continueApproval(settings, op)).rejects.toBeInstanceOf(ApprovalNotRecorded);
    expect(log.landed.some((record) => record.kind === "approve_session")).toBe(false);
    expect(starts).toEqual([]);
    expect(loadPending(settings)).toEqual([]);
  }
});

test("provisional: X at the strict successor, already resolved, is judged by R1(b) with that P; nothing is written again", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "lost");
  // 別の写し（同じ写しを持つ別のタブ）が、X を取り消した。そのあと、同じアプリが別に接続した。
  log.elsewhere({ kind: "cancel_session", operationId: op.operationId });
  expect(provisionalStatus(log.snapshot(), op)).toMatchObject({
    kind: "resolved",
    op: { provisionalSeq: 11, provisionalFrom: "append" },
  });
  await expect(continueApproval(settings, op)).rejects.toBeInstanceOf(ApprovalStopped);
  expect(starts).toEqual([]);
  expect(log.landed.filter((record) => record.kind === "approve_session")).toHaveLength(1);

  // 接続が P より後に動いていれば、止まったとも確定とも言わない。
  const later = new ChainLog();
  const tab = settingsWith(later, fakeApi().api);
  const copy = await provisionalCopy(later, tab, "lost");
  later.elsewhere({ kind: "cancel_session", operationId: copy.op.operationId });
  later.connection.set(CLIENT, 20);
  later.checkpoint();
  await expect(continueApproval(tab, copy.op)).rejects.toBeInstanceOf(ApprovalUnconfirmed);
});

test("provisional: an unreadable successor or a different hash keeps the copy unconfirmed; a different content is unconfirmed and removed; nothing is rewritten", async () => {
  // 差し戻し 1（t229-2）: sentHead の厳密な後続を確かめられない場面は、写しを残す（ProvisionalUnknown）。
  const cases: [
    "lost" | "drop",
    (log: ChainLog, op: PendingApproval) => PendingApproval,
    "kept" | "removed",
  ][] = [
    // 後続を読めない（チェックポイントより前で消えた、親を持たない entry）。
    [
      "lost",
      (log, op) => {
        log.elsewhere({ kind: "cancel_session", operationId: op.operationId });
        log.unreadable.add(11);
        return op;
      },
      "kept",
    ],
    // head は同じ位置だが、hash が違う（別のログ）。
    ["drop", (_, op) => ({ ...op, sentHead: { seq: 10, hash: hashOf(10, "x") } }), "kept"],
    // head は進み、sentHead の位置の hash が違う（親が一致しない）。
    [
      "drop",
      (log, op) => {
        log.elsewhere({ kind: "cancel_session", operationId: "z".repeat(32) });
        return { ...op, sentHead: { seq: 10, hash: hashOf(10, "x") } };
      },
      "kept",
    ],
    // 後続の X の内容が写しと違う（X は未解決でなく、この写しはもう付与しない）。
    [
      "lost",
      (log, op) => {
        log.elsewhere({ kind: "cancel_session", operationId: op.operationId });
        return { ...op, expectedGeneration: 9 };
      },
      "removed",
    ],
  ];
  for (const [fault, change, copy] of cases) {
    stubStorage();
    const log = new ChainLog();
    const { api, starts } = fakeApi();
    const settings = settingsWith(log, api);
    const { op } = await provisionalCopy(log, settings, fault);
    const changed = change(log, op);
    // 保存の写しも同じ形にする（保存とメモリの同じ段階の写しは、保存のほうの値を使う）。
    writeCopy(settings, changed);
    const before = log.landed.length;
    const failure = await continueApproval(settings, changed).catch((cause: unknown) => cause);
    const outcome =
      failure instanceof ApprovalUnconfirmed
        ? "unconfirmed"
        : failure instanceof ProvisionalUnknown && failure.saved === true
          ? "pending"
          : "other";
    expect({ outcome, copies: loadPending(settings).length }).toEqual(
      copy === "kept" ? { outcome: "pending", copies: 1 } : { outcome: "unconfirmed", copies: 0 },
    );
    expect(log.landed).toHaveLength(before);
    expect(starts).toEqual([]);
  }
});

test("provisional: when the log stays unreadable, the copy stays provisional with the same sentHead", async () => {
  const log = new ChainLog();
  const { api } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "drop");
  log.unavailable = true;
  await expect(resumeApprovals(settings)).rejects.toMatchObject({ saved: true });
  log.unavailable = false;
  log.faults.set("approve_session", "drop");
  await expect(continueApproval(settings, op)).rejects.toMatchObject({ saved: true });
  expect(loadPending(settings)).toMatchObject([
    { stage: "provisional", sentHead: { seq: 10, hash: hashOf(10) } },
  ]);
});

test("provisional (R2): a provisional copy made with another device key is never sent again", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "drop");
  const other = { ...op, deviceKey: "ee".repeat(32) };
  writeCopy(settings, other);
  await expect(continueApproval(settings, other)).rejects.toBeInstanceOf(ApprovalUnconfirmed);
  expect(log.landed).toEqual([]);
  expect(starts).toEqual([]);
  expect(loadPending(settings)).toEqual([]);
});

// ───── R1(a): 取り消しの送り直し ─────

test("R1(a): a lost cancel sent again to the same H is a stop only for the same content at H + 1", async () => {
  const log = new ChainLog();
  const { api } = fakeApi([conflict]);
  const settings = settingsWith(log, api);
  log.faults.set("cancel_session", "lost");
  const failure = await approveClient(settings, CLIENT, "reauthorize", permissions, shownRow).catch(
    (cause: unknown) => cause,
  );
  log.faults.delete("cancel_session");
  // 送り直しの tag_taken は H + 1（= 12）の同じ内容: この写しの取り消しの確定。
  expect(failure).toBeInstanceOf(ApprovalStopped);
  expect(log.landed.map((record) => record.kind)).toEqual(["approve_session", "cancel_session"]);

  // 対照: 届かなかった取り消しのあいだに、別の写しが同じ取り消しを H + 1 より後に書いた。送り直しの tag_taken は
  // H + 1 ではないので (a) にせず、読み直した (b) で決める（接続の位置が P より後なら確かめられない）。
  stubStorage();
  const other = new ChainLog();
  const tab = settingsWith(other, fakeApi([conflict]).api);
  const append = other.appendDecision.bind(other);
  let dropped = false;
  other.appendDecision = (after, decision) => {
    if (decision.kind === "cancel_session" && !dropped) {
      dropped = true;
      // 同じアプリの別の接続（接続の位置が P より後）と、別の写しの同じ取り消し。
      other.connection.set(CLIENT, other.elsewhere({ kind: "confirm", jobId: "j".repeat(32) }));
      other.elsewhere(decision);
      return Promise.resolve({ result: "unavailable", reason: "transport" });
    }
    return append(after, decision);
  };
  const second = await approveClient(tab, CLIENT, "reauthorize", permissions, shownRow).catch(
    (cause: unknown) => cause,
  );
  expect(second).not.toBeInstanceOf(ApprovalStopped);
  expect(second).toBeInstanceOf(ApprovalUnconfirmed);
});

test("R1(a): when the resend of a lost cancel is also unknown, the cancel stays pending", async () => {
  const log = new ChainLog();
  const { api } = fakeApi([conflict]);
  const settings = settingsWith(log, api);
  log.faults.set("cancel_session", "drop");
  const failure = await approveClient(settings, CLIENT, "reauthorize", permissions, shownRow).catch(
    (cause: unknown) => cause,
  );
  if (!(failure instanceof CancelPending)) throw new TypeError("expected CancelPending");
  expect(await reapprovalOutcome(settings, failure.op, failure)).toBe("cancelling");
  expect(log.pending.size).toBe(1);
});

// ───── R5: PR-1 の読み手と PR-2 の写しの共存 ─────

test("coexistence: the PR-1 reader never touches a PR-2 provisional copy, even for its own memory copy of the same operation", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "lost");
  const saved = storage.get(key(op.operationId, 2));
  expect(pr1Pending.newerOperations(settings)).toEqual([op.operationId]);
  expect(pr1Pending.loadPending(settings)).toEqual([]);
  await expect(pr1Approval.resumeApprovals(settings)).resolves.toBe(0);
  // 旧の読み手のメモリに、同じ操作の版 1 の写し（http）がある。
  const memory: pr1Pending.PendingApproval = {
    v: 1,
    operationId: op.operationId,
    accountId: ACCOUNT,
    signerKey: SIGNER,
    deviceKey: DEVICE,
    client: CLIENT,
    expectedGeneration: 1,
    kind: "reauthorize",
    permissions,
    provisionalSeq: 11,
    provisionalFrom: "append",
    startBy: NOW + 3600,
    stage: "http",
  };
  await expect(pr1Approval.continueApproval(settings, memory)).rejects.toBeInstanceOf(
    pr1Reapproval.ApprovalNewer,
  );
  expect(await pr1Reapproval.reapprovalOutcome(settings, memory)).toBe("newer");
  expect(starts).toEqual([]);
  expect(storage.get(key(op.operationId, 2))).toBe(saved);
  expect(storage.has(key(op.operationId, 1))).toBe(false);
  expect(log.pending.has(op.operationId)).toBe(true);
});

test("coexistence: the PR-2 reader continues a PR-1 copy once, moves it to version 2 and removes the version-1 key", async () => {
  const log = new ChainLog();
  // PR-1 の書き手: 開始の要求が一時的に断られ、版 1 の http の写しが残る。
  const first = fakeApi([
    () => Response.json({ error: { code: "rate_limited", message: "x" } }, { status: 429 }),
  ]);
  const settings = settingsWith(log, first.api);
  await expect(
    pr1Approval.approveClient(settings, CLIENT, "reauthorize", permissions, shownRow),
  ).rejects.toMatchObject({ code: "rate_limited" });
  const [legacy] = pr1Pending.loadPending(settings);
  const operationId = required(legacy, "the PR-1 copy").operationId;
  expect(storage.has(key(operationId, 1))).toBe(true);

  // PR-2 の読み手が再開する。版 1 の写しを読み、同じ操作を一度だけ送って確定する。
  const second = fakeApi();
  const tab = settingsWith(log, second.api);
  expect(loadPending(tab)).toMatchObject([{ operationId, stage: "http", v: 1 }]);
  await expect(resumeApprovals(tab)).resolves.toBe(1);
  expect(second.starts).toHaveLength(1);
  expect(storage.has(key(operationId, 1))).toBe(false);
  expect(storage.has(key(operationId, 2))).toBe(false);
  expect(log.connection.get(CLIENT)).toBe(11);
  // PR-1 の読み手のメモリの写しは、もう解決した操作を確定と判定する（送らない）。
  await expect(
    pr1Approval.continueApproval(tab, required(legacy, "copy")),
  ).resolves.toBeUndefined();
  expect(second.starts).toHaveLength(1);
});

test("coexistence: with a PR-1 http copy and a PR-2 cancel copy of the same operation, PR-2 cancels without a start and PR-1 does not touch it", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  log.elsewhere({
    kind: "approve_session",
    client: CLIENT,
    operationId: "x".repeat(32),
    expectedGeneration: 1,
    effect: { kind: "reauthorize", permissions },
  });
  const base = {
    operationId: "x".repeat(32),
    accountId: ACCOUNT,
    signerKey: SIGNER,
    deviceKey: DEVICE,
    client: CLIENT,
    expectedGeneration: 1,
    kind: "reauthorize",
    permissions,
    provisionalSeq: 11,
    provisionalFrom: "append",
    startBy: NOW + 3600,
  } as const;
  storage.set(key(base.operationId, 1), JSON.stringify({ ...base, v: 1, stage: "http" }));
  storage.set(
    key(base.operationId, 2),
    JSON.stringify({ ...base, v: 2, stage: "cancel", cancelReason: "conflict" }),
  );
  // PR-1 の読み手は、新しい版の写しがあるので触らない。
  await expect(pr1Approval.resumeApprovals(settings)).resolves.toBe(0);
  expect(starts).toEqual([]);
  // PR-2 の読み手は、段階の進んだ cancel を選ぶ。開始の要求は送らず、取り消しを確かめて止まる。
  expect(loadPending(settings)).toMatchObject([{ stage: "cancel", v: 2 }]);
  await expect(resumeApprovals(settings)).rejects.toBeInstanceOf(ApprovalStopped);
  expect(starts).toEqual([]);
  expect(log.pending.size).toBe(0);
  expect(log.connection.get(CLIENT)).toBeUndefined();
  expect([...storage.keys()]).toEqual([]);
});

test("coexistence: a PR-1 cancel copy outranks a PR-2 provisional copy of the same operation", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "lost");
  storage.set(
    key(op.operationId, 1),
    JSON.stringify({
      ...op,
      v: 1,
      stage: "cancel",
      cancelReason: "conflict",
      sentHead: undefined,
      provisionalSeq: 11,
      provisionalFrom: "append",
    }),
  );
  expect(loadPending(settings)).toMatchObject([{ stage: "cancel" }]);
  await expect(resumeApprovals(settings)).rejects.toBeInstanceOf(ApprovalStopped);
  expect(starts).toEqual([]);
  expect(log.connection.get(CLIENT)).toBeUndefined();
});

test("coexistence: a copy of a version newer than 2 is not touched by the PR-2 reader", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "lost");
  storage.set(key(op.operationId, 3), JSON.stringify({ v: 3, stage: "later" }));
  expect(loadPending(settings)).toEqual([]);
  await expect(continueApproval(settings, op)).rejects.toBeInstanceOf(ApprovalNewer);
  expect(await reapprovalOutcome(settings, op)).toBe("newer");
  expect(starts).toEqual([]);
});

// ───── 差し戻し 1（t229）: sentHead の厳密な後続を確かめられないときは写しを残す・保存の状況 ─────

test("t229-2: a stale head below sentHead keeps the provisional copy unconfirmed; once the log reads up to it, the same copy goes on", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "drop");
  const catchUp = log.catchUp.bind(log);
  // sentHead（位置 10）に届いていない、古い検証済みの head を返す。
  log.catchUp = () =>
    Promise.resolve({
      result: "current",
      snapshot: { ...log.snapshot(), head: { seq: 8, hash: hashOf(8) } },
    } as const);
  const failure = await continueApproval(settings, op).catch((cause: unknown) => cause);
  expect(failure).not.toBeInstanceOf(ApprovalUnconfirmed);
  expect(failure).toMatchObject({ op: { operationId: op.operationId } });
  expect(await reapprovalOutcome(settings, op)).toBe("unconfirmed");
  expect(loadPending(settings)).toMatchObject([{ stage: "provisional", sentHead: op.sentHead }]);
  expect(log.landed).toEqual([]);
  // 読めるようになったら、同じ写しで照合して進める（head は sentHead のまま）。
  log.catchUp = catchUp;
  await expect(continueApproval(settings, op)).resolves.toMatchObject({ generation: 2 });
  expect(log.landed.map((record) => record.kind)).toEqual(["approve_session", "confirm_session"]);
  expect(starts).toHaveLength(1);
});

test("t229-2: a successor that cannot be read yet, or a different hash at sentHead, keeps the copy; a readable successor later decides", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "lost");
  log.elsewhere({ kind: "cancel_session", operationId: op.operationId });
  log.unreadable.add(11);
  const failure = await continueApproval(settings, op).catch((cause: unknown) => cause);
  expect(failure).not.toBeInstanceOf(ApprovalUnconfirmed);
  expect(await reapprovalOutcome(settings, op)).toBe("unconfirmed");
  expect(loadPending(settings)).toHaveLength(1);
  // 後続を読めるようになった: X は sentHead の後続にあり、取り消しで解決している（R1(b) で止まった）。
  log.unreadable.clear();
  await expect(continueApproval(settings, op)).rejects.toBeInstanceOf(ApprovalStopped);
  expect(loadPending(settings)).toEqual([]);
  expect(starts).toEqual([]);

  // 同じ位置で hash が違う head も、写しを消さない（書き直さない）。
  stubStorage();
  const other = new ChainLog();
  const tab = settingsWith(other, fakeApi().api);
  const copy = await provisionalCopy(other, tab, "drop");
  const forked = { ...copy.op, sentHead: { seq: 10, hash: hashOf(10, "x") } };
  writeCopy(tab, forked);
  const forkedFailure = await continueApproval(tab, forked).catch((cause: unknown) => cause);
  expect(forkedFailure).not.toBeInstanceOf(ApprovalUnconfirmed);
  expect(loadPending(tab)).toHaveLength(1);
  expect(other.landed).toEqual([]);
});

test("t229-3: when the storage cannot be read while settling, the copy is not reported as saved; an unwritable storage is reported as unsaved", async () => {
  const log = new ChainLog();
  const { api } = fakeApi();
  let broken = false;
  let writable = true;
  const pending: NonNullable<ClientSettings["pending"]> = {
    getItem(name) {
      if (broken) throw new Error("storage gone");
      return storage.get(name) ?? null;
    },
    key: (index) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
    setItem(name, value) {
      if (!writable) throw new Error("quota");
      storage.set(name, value);
    },
    removeItem(name) {
      storage.delete(name);
    },
  };
  const settings = { ...settingsWith(log, api), pending };
  writable = false;
  const { op, failure } = await provisionalCopy(log, settings, "drop");
  // 書けなかった（読みは通る）: 保存していないと分かる。
  expect(storage.size).toBe(0);
  expect(failure).toMatchObject({ saved: false });
  // 進め始めた時点では保存を読めた（写しは無い）。ログの取得の失敗の応答のときには、保存も読めない。
  const catchUp = log.catchUp.bind(log);
  log.catchUp = () => {
    broken = true;
    return Promise.resolve({ result: "unavailable", reason: "transport" } as const);
  };
  const unreadable = await continueApproval(settings, op).catch((cause: unknown) => cause);
  log.catchUp = catchUp;
  expect(unreadable).toMatchObject({ op: { operationId: op.operationId } });
  // oxlint-disable-next-line unicorn/no-useless-undefined -- 保存の状況が分からないことを、値 undefined で見る
  expect(unreadable).toHaveProperty("saved", undefined);
});

// ───── PR-3: 後続を確かめられないまま残る写しを、利用者が明示的に片付ける（権限は変えない） ─────

test("PR-3: a provisional copy whose strict successor cannot be read past sentHead is marked so, and only then is removed on request without writing the log", async () => {
  const log = new ChainLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "lost");
  // X は着いて、別の写しの取り消しで解決した。その後続（位置 11）は、この端末のログで読めない。
  log.elsewhere({ kind: "cancel_session", operationId: op.operationId });
  log.unreadable.add(11);
  const failure = await continueApproval(settings, op).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ProvisionalUnknown);
  expect(failure).toMatchObject({ saved: true, stuck: true });
  const before = log.landed.length;
  const connection = new Map(log.connection);
  await expect(discardUnverifiable(settings, op)).resolves.toBe(true);
  expect(loadPending(settings)).toEqual([]);
  // ログには何も書かず、許可（接続の位置）も変えない。開始の要求も送らない。
  expect(log.landed).toHaveLength(before);
  expect(log.connection).toEqual(connection);
  expect(starts).toEqual([]);
});

test("PR-3: a provisional copy is not cleaned up while its successor may still be read, X is unresolved, or the head has not passed sentHead", async () => {
  // (1) head が sentHead に届いていない古い読み（X が未解決かも分からない）。
  const log = new ChainLog();
  const { api } = fakeApi();
  const settings = settingsWith(log, api);
  const { op } = await provisionalCopy(log, settings, "drop");
  const catchUp = log.catchUp.bind(log);
  log.catchUp = () =>
    Promise.resolve({
      result: "current",
      snapshot: { ...log.snapshot(), head: { seq: 8, hash: hashOf(8) } },
    } as const);
  const stale = await continueApproval(settings, op).catch((cause: unknown) => cause);
  expect(stale).toMatchObject({ stuck: false });
  await expect(discardUnverifiable(settings, op)).resolves.toBe(false);
  log.catchUp = catchUp;
  expect(loadPending(settings)).toHaveLength(1);
  // (2) head は sentHead のまま（送り直せる）。
  await expect(discardUnverifiable(settings, op)).resolves.toBe(false);
  expect(loadPending(settings)).toHaveLength(1);
  // (3) X は未解決（ログで仮記録が見える）。
  stubStorage();
  const other = new ChainLog();
  const tab = settingsWith(other, fakeApi().api);
  const pending = await provisionalCopy(other, tab, "lost");
  await expect(discardUnverifiable(tab, pending.op)).resolves.toBe(false);
  expect(loadPending(tab)).toHaveLength(1);
  // (4) 後続を読めるようになった: 片付けず、通常の照合で決める。
  other.elsewhere({ kind: "cancel_session", operationId: pending.op.operationId });
  await expect(discardUnverifiable(tab, pending.op)).resolves.toBe(false);
  await expect(continueApproval(tab, pending.op)).rejects.toBeInstanceOf(ApprovalStopped);
});
